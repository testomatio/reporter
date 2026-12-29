import createDebugMessages from 'debug';
import { S3 } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import fs from 'fs';
import os from 'os';
import path from 'path';
import promiseRetry from 'promise-retry';
import pc from 'picocolors';
import { APP_PREFIX } from './constants.js';
import { filesize as prettyBytes } from 'filesize';
import { log } from './utils/log.js';

const debug = createDebugMessages('@testomatio/reporter:file-uploader');

export class S3Uploader {
  constructor() {
    this.isEnabled = undefined;
    this.storeEnabled = true;
    this.config = undefined;

    /**
     * @type {{path: string, size: number}[]}
     */
    this.skippedUploads = [];
    this.failedUploads = [];
    this.warnedDisabledUpload = false;
    /**
     * @type {{path: string, size: number, link: string}[]}
     */
    this.successfulUploads = [];

    this.configKeys = [
      'S3_ENDPOINT',
      'S3_REGION',
      'S3_BUCKET',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'S3_SESSION_TOKEN',
      'S3_FORCE_PATH_STYLE',
      'TESTOMATIO_DISABLE_ARTIFACTS',
      'TESTOMATIO_PRIVATE_ARTIFACTS',
      'TESTOMATIO_ARTIFACT_MAX_SIZE_MB',
    ];
  }

  resetConfig() {
    this.config = undefined;
    this.isEnabled = undefined;
  }

  /**
   *
   * @returns {Record<string, string>}
   */
  getConfig() {
    if (this.config) return this.config;
    this.config = this.configKeys.reduce((acc, key) => {
      acc[key] = process.env[key];
      return acc;
    }, {});
    return this.config;
  }

  getMaskedConfig() {
    return Object.fromEntries(
      Object.entries(this.getConfig()).map(([key, value]) => [
        key,
        key === 'S3_SECRET_ACCESS_KEY' || key === 'S3_ACCESS_KEY_ID' ? '***' : value,
      ]),
    );
  }

  checkEnabled() {
    if (this.isEnabled !== undefined) return this.isEnabled;

    const { S3_BUCKET, TESTOMATIO_DISABLE_ARTIFACTS } = this.getConfig();
    if (!S3_BUCKET) debug(`Artifacts uploading is disabled because S3_BUCKET is not set`);
    this.isEnabled = !!(S3_BUCKET && !TESTOMATIO_DISABLE_ARTIFACTS);

    if (this.isEnabled) debug('S3 uploader is enabled');
    debug(this.getMaskedConfig());

    return this.isEnabled;
  }

  enableLogStorage() {
    this.storeEnabled = true;
  }

  disableLogStorage() {
    this.storeEnabled = false;
  }

  /**
   * Warns once when artifact uploading is disabled not intentionally by the user,
   * e.g. S3 credentials were not obtained from Testomat.io and no custom S3 storage is configured.
   * Without this warning artifacts are skipped silently.
   */
  #warnDisabledUpload(runId) {
    if (this.warnedDisabledUpload) return;

    const { S3_BUCKET, TESTOMATIO_DISABLE_ARTIFACTS } = this.getConfig();
    // uploading was intentionally disabled by the user or a custom S3 storage is used, nothing to warn about
    if (TESTOMATIO_DISABLE_ARTIFACTS || S3_BUCKET) return;

    this.warnedDisabledUpload = true;
    const command = `TESTOMATIO=<your_api_key> TESTOMATIO_RUN=${
      runId || '<run_id>'
    } npx @testomatio/reporter upload-artifacts`;
    log.warn(
      `🗄️ ${pc.yellow('Artifacts uploading is disabled: S3 credentials were not obtained from Testomat.io')}`,
      pc.yellow('(and no custom S3 storage is configured).'),
      'Artifacts will not be uploaded.',
      `\nRun "${pc.magenta(command)}" later with valid S3 credentials to re-upload artifacts to this run.`,
    );
  }

  /**
   *
   * @param {*} Body
   * @param {*} Key
   * @param {{path: string, size?: number}} file
   * @returns
   */
  async #uploadToS3(Body, Key, file) {
    const { S3_BUCKET, TESTOMATIO_PRIVATE_ARTIFACTS } = this.getConfig();
    const ACL = TESTOMATIO_PRIVATE_ARTIFACTS ? 'private' : 'public-read';

    if (!S3_BUCKET || !Body) {
      console.log(
        APP_PREFIX,
        pc.bold(pc.red(`Failed uploading '${Key}'. Please check S3 credentials`)),
        this.getMaskedConfig(),
      );
      return;
    }

    debug('Uploading to S3:', Key);

    const s3Config = this.#getS3Config();
    const s3 = new S3(s3Config);
    const params = {
      Bucket: S3_BUCKET,
      Key,
      Body,
    };
    // disable ACL for I AM roles
    if (!s3Config.credentials.sessionToken) {
      params.ACL = ACL;
    }

    try {
      const upload = new Upload({ client: s3, params });

      const link = await this.getS3LocationLink(upload);
      this.successfulUploads.push({ path: file.path, size: file.size, link });
      debug(`📤 Uploaded artifact. File: ${file.path}, size: ${prettyBytes(file.size || 0)}, link: ${link}`);
      return link;
    } catch (e) {
      this.failedUploads.push({ path: file.path, size: file.size });
      debug('S3 uploading error:', e);
      log.info('Upload failed:', e.message, '\nConfig:\n', this.getMaskedConfig());
    }
  }

  /**
   * Returns an array of uploaded files
   *
   * @returns {{rid: string, file: string, uploaded: boolean}[]}
   */
  readUploadedFiles(runId) {
    const tempFilePath = this.#getFilePathWithUploadsList(runId);

    debug('Reading file', tempFilePath);

    if (!fs.existsSync(tempFilePath)) {
      debug('File not found:', tempFilePath);
      return [];
    }

    const stats = fs.statSync(tempFilePath);
    debug('Artifacts file stats:', +stats.mtime);
    debug('Current time:', +new Date());
    const diff = +new Date() - +stats.mtime;
    debug('Diff:', diff);
    const diffHours = diff / 1000 / 60 / 60;
    debug('Diff hours:', diffHours);
    if (diffHours > 3) {
      log.info("Artifacts file is too old, can't process artifacts. Please re-run the tests.");
      return [];
    }

    const data = fs.readFileSync(tempFilePath, 'utf8');
    debug('Artifacts file contents:', data);
    const lines = data.split('\n').filter(Boolean);
    return lines.map(line => JSON.parse(line));
  }

  #getFilePathWithUploadsList(runId) {
    const tempFilePath = path.join(os.tmpdir(), `testomatio.run.${runId}.json`);
    if (!fs.existsSync(tempFilePath)) {
      debug('Creating artifacts file:', tempFilePath);
      fs.writeFileSync(tempFilePath, '');
    }
    return tempFilePath;
  }

  storeUploadedFile(filePath, runId, rid, uploaded = false) {
    if (!this.storeEnabled) return;

    if (!filePath || !runId || !rid) return;

    const tempFilePath = this.#getFilePathWithUploadsList(runId);

    if (typeof filePath === 'object') {
      filePath = filePath.path;
    }

    if (typeof filePath === 'string' && !path.isAbsolute(filePath)) {
      filePath = path.join(process.cwd(), filePath);
    }

    // Normalize path separators for cross-platform compatibility
    if (typeof filePath === 'string') {
      filePath = filePath.replace(/\\/g, '/');
    }

    const data = { rid, file: filePath, uploaded };
    const jsonLine = `${JSON.stringify(data)}\n`;
    fs.appendFileSync(tempFilePath, jsonLine);
  }

  /**
   * @param {*} filePath
   * @param {*} pathInS3 contains runId, rid and filename
   * @returns
   */
  async uploadFileByPath(filePath, pathInS3) {
    /* WDIO: some artifacts uploading started before createRun function completion
    probably, the reason is that run is NOT created in adapter (but via cli) */
    this.isEnabled = this.isEnabled ?? this.checkEnabled();

    const [runId, rid] = pathInS3;

    if (!filePath) return;

    let fileSize = null;
    let fileSizeInMb = null;

    try {
      // file may not exist
      fileSize = fs.statSync(filePath).size || 0;
      fileSizeInMb = Number((fileSize / (1024 * 1024)).toFixed(2));
    } catch (e) {
      debug(`File ${filePath} does not exist`);
    }

    if (!this.isEnabled) {
      this.#warnDisabledUpload(runId);
      this.storeUploadedFile(filePath, runId, rid, false);
      this.skippedUploads.push({ path: filePath, size: fileSize });
      return;
    }

    const { S3_BUCKET, TESTOMATIO_ARTIFACT_MAX_SIZE_MB } = this.getConfig();

    debug('Started upload', filePath, 'to', S3_BUCKET);

    const isFileExist = await this.checkArtifactExistsInFileSystem(filePath, 20, 500);

    if (!isFileExist) {
      console.error(pc.yellow(`Artifacts file ${filePath} does not exist. Skipping...`));
      return;
    }

    // skipping artifact only if: 1. storing to file is enabled, 2. max size is set and 3. file size exceeds the limit
    if (
      this.storeEnabled &&
      TESTOMATIO_ARTIFACT_MAX_SIZE_MB &&
      fileSizeInMb > parseFloat(TESTOMATIO_ARTIFACT_MAX_SIZE_MB)
    ) {
      const skippedArtifact = { path: filePath, size: fileSize };
      this.storeUploadedFile(filePath, runId, rid, false);
      this.skippedUploads.push(skippedArtifact);
      debug(pc.yellow(`Artifacts file ${JSON.stringify(skippedArtifact)} exceeds the maximum allowed size. Skipping.`));
      return;
    }
    debug('File:', filePath, 'exists, size:', prettyBytes(fileSize));

    const fileStream = fs.createReadStream(filePath);
    const Key = pathInS3.filter(p => !!p).join('/');

    const link = await this.#uploadToS3(fileStream, Key, { path: filePath, size: fileSize });

    this.storeUploadedFile(filePath, runId, rid, !!link);

    return link;
  }

  /**
   * @param {Buffer} buffer
   * @param {string[]} pathInS3
   * @returns
   */
  async uploadFileAsBuffer(buffer, pathInS3) {
    /* WDIO: some artifacts uploading started before createRun function completion
    probably, the reason is that run is NOT created in adapter (but via cli) */

    this.isEnabled = this.isEnabled ?? this.checkEnabled();
    if (!this.isEnabled) {
      this.#warnDisabledUpload(pathInS3[0]);
      return;
    }

    let Key = pathInS3.filter(p => !!p).join('/');
    const ext = this.#getFileExtBase64(buffer.toString('base64'));

    if (ext) {
      Key = `${Key}.${ext}`;
    }

    return this.#uploadToS3(buffer, Key, { path: Key });
  }

  async checkArtifactExistsInFileSystem(filePath, attempts = 5, intervalMs = 500) {
    return promiseRetry(
      async (retry, number) => {
        try {
          fs.accessSync(filePath);
          return true;
        } catch (err) {
          if (number === attempts) {
            return false;
          }
          debug(`File not found, retrying (attempt ${number}/${attempts})`);
          await new Promise(resolve => {
            setTimeout(resolve, intervalMs);
          });
          retry(err);
        }
      },
      {
        retries: attempts,
        minTimeout: intervalMs,
        maxTimeout: intervalMs,
      },
    );
  }

  /**
   * Download an artifact by its link: from the configured bucket through S3, otherwise over plain HTTP.
   *
   * @param {string} link
   * @param {string} filePath
   */
  async downloadFile(link, filePath) {
    const { S3_BUCKET } = this.getConfig();
    const Key = getS3KeyFromUrl(link, S3_BUCKET);

    if (!Key) {
      debug('Downloading over HTTP:', link);
      await this.downloadByUrl(link, filePath);
      return;
    }

    debug('Downloading from S3:', Key);
    const s3 = new S3(this.#getS3Config());
    const object = await s3.getObject({ Bucket: S3_BUCKET, Key });
    this.#saveFile(filePath, await object.Body.transformToByteArray());
  }

  /**
   * Download a file over plain HTTP, without S3 credentials: a public or a presigned URL.
   *
   * @param {string} url
   * @param {string} filePath
   */
  async downloadByUrl(url, filePath) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    this.#saveFile(filePath, await response.arrayBuffer());
  }

  #saveFile(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(content));
  }

  async getS3LocationLink(out) {
    const response = await out.done();

    let s3Location = response?.Location?.trim();

    if (!s3Location) {
      s3Location = out?.singleUploadResult?.Location;
      debug('Uploaded singleUploadResult.Location', s3Location);

      if (!s3Location) {
        throw new Error("Problems getting the S3 artifact's link. Please check S3 permissions!");
      }
    }

    // Normalize the URL
    if (!s3Location.startsWith('http')) {
      s3Location = `https://${s3Location}`;
    }

    return s3Location;
  }

  #getFileExtBase64(str) {
    const type = str.charAt(0);

    return (
      {
        '/': 'jpg',
        i: 'png',
        R: 'gif',
        U: 'webp',
      }[type] || ''
    );
  }

  #getS3Config() {
    const { S3_REGION, S3_SESSION_TOKEN, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_FORCE_PATH_STYLE, S3_ENDPOINT } =
      this.getConfig();

    const cfg = {
      region: S3_REGION,
      credentials: {
        accessKeyId: S3_ACCESS_KEY_ID,
        secretAccessKey: S3_SECRET_ACCESS_KEY,
      },
    };

    if (S3_FORCE_PATH_STYLE) {
      cfg.forcePathStyle = !['false', '0'].includes(String(S3_FORCE_PATH_STYLE || '').toLowerCase());
    }

    if (S3_SESSION_TOKEN) {
      cfg.credentials.sessionToken = S3_SESSION_TOKEN;
    }

    if (S3_ENDPOINT) {
      cfg.endpoint = S3_ENDPOINT;
    }

    return cfg;
  }
}

/**
 * Object key of an artifact link in the given bucket, for both virtual-hosted (bucket.host/key)
 * and path style (host/bucket/key) links; null when the link points to another bucket.
 *
 * @param {string} link
 * @param {string} [bucket]
 * @returns {string|null}
 */
export function getS3KeyFromUrl(link, bucket) {
  if (!bucket) return null;

  let url;
  try {
    url = new URL(link);
  } catch (e) {
    return null;
  }

  const objectPath = decodeURIComponent(url.pathname.slice(1));
  if (url.hostname.startsWith(`${bucket}.`)) return objectPath || null;
  if (objectPath.startsWith(`${bucket}/`)) return objectPath.slice(bucket.length + 1) || null;
  return null;
}
