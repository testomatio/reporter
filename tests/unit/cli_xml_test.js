import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'node:child_process';

const cliPath = path.resolve(process.cwd(), 'src/bin/cli.js');
const reportXmlPath = path.resolve(process.cwd(), 'src/bin/reportXml.js');

const JUNIT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="root" tests="1" failures="0">
  <testsuite name="Suite A" tests="1" failures="0" time="0.1">
    <testcase name="passes" classname="Suite A" time="0.1"/>
  </testsuite>
</testsuites>`;

function runNode(script, args, cwd) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.TESTOMATIO;
    const child = spawn(process.execPath, [script, ...args], {
      env,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => (stdout += d.toString()));
    child.stderr.on('data', d => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

function createProject() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-xml-'));
  const reportsDir = path.join(cwd, 'reports');
  const nestedDir = path.join(reportsDir, 'nested');
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, 'junit1.xml'), JUNIT_XML);
  fs.writeFileSync(path.join(nestedDir, 'junit2.xml'), JUNIT_XML);
  return { cwd, reportsDir };
}

for (const [name, script, command] of [
  ['cli xml', cliPath, 'xml'],
  ['report-xml', reportXmlPath, null],
]) {
  describe(name, function () {
    this.timeout(30000);

    let cwd;
    let reportsDir;

    const run = (args, runCwd) => runNode(script, command ? [command, ...args] : args, runCwd);

    beforeEach(() => {
      ({ cwd, reportsDir } = createProject());
    });

    afterEach(() => {
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it('parses reports from an absolute --dir outside of cwd', async () => {
      const { code, stdout, stderr } = await run(['**/*.xml', '--dir', reportsDir], cwd);

      expect(stderr).to.not.include('ENOENT');
      expect(code).to.equal(0);
      expect(stdout).to.include('Parsed junit1.xml');
      expect(stdout).to.include(path.join('nested', 'junit2.xml'));
    });

    it('parses reports from a relative --dir', async () => {
      const { code, stdout, stderr } = await run(['**/*.xml', '--dir', 'reports'], cwd);

      expect(stderr).to.not.include('ENOENT');
      expect(code).to.equal(0);
      expect(stdout).to.include('Parsed junit1.xml');
    });

    it('keeps working without --dir', async () => {
      const { code, stdout, stderr } = await run(['**/*.xml'], reportsDir);

      expect(stderr).to.not.include('ENOENT');
      expect(code).to.equal(0);
      expect(stdout).to.include('Parsed junit1.xml');
    });

    it('still reports when no reports are found', async () => {
      const { code, stdout } = await run(['missing.xml', '--dir', reportsDir], cwd);

      expect(code).to.not.equal(0);
      expect(stdout).to.include('No XML files found');
    });
  });
}
