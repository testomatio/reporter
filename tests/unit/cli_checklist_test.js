import { expect } from 'chai';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawn } from 'node:child_process';
import ServerMock from 'mock-http-server';
import { ChecklistBuilder, parseChecklist } from '../../src/checklist.js';

const host = 'localhost';
const port = 19061;
const TESTOMATIO_URL = `http://${host}:${port}`;
const RUN_ID = 'checklistrun1';
const cliPath = path.resolve(process.cwd(), 'src/bin/cli.js');

function runCli(args, env = {}, stdin = null) {
  return new Promise((resolve, reject) => {
    const childEnv = {
      ...process.env,
      TESTOMATIO: 'faketoken',
      TESTOMATIO_URL,
    };
    for (const key of [
      'TESTOMATIO_RUN',
      'TESTOMATIO_CREATE',
      'TESTOMATIO_PROCEED',
      'TESTOMATIO_DEBUG',
      'TESTOMATIO_API_KEY',
      'TESTOMATIO_TOKEN',
    ]) {
      delete childEnv[key];
    }
    Object.assign(childEnv, env);

    const child = spawn(process.execPath, [cliPath, ...args], {
      env: childEnv,
      stdio: [stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (stdin !== null) child.stdin.end(stdin);

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => (stdout += d.toString()));
    child.stderr.on('data', d => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

const json = body => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function mockApi(server) {
  server.on({ method: 'POST', path: '/api/reporter', reply: json({ uid: RUN_ID, url: `${TESTOMATIO_URL}/run` }) });
  server.on({ method: 'PUT', path: `/api/reporter/${RUN_ID}`, reply: json({ uid: RUN_ID }) });
  server.on({ method: 'POST', path: `/api/reporter/${RUN_ID}/testrun`, reply: json({}) });
}

function reportedTests(server) {
  return server
    .requests({ method: 'POST', path: `/api/reporter/${RUN_ID}/testrun` })
    .flatMap(req => req.body.tests || [req.body]);
}

describe('checklist', () => {
  describe('ChecklistBuilder', () => {
    it('keeps the order of items and attaches messages to the item before', () => {
      const builder = new ChecklistBuilder();
      builder.add('passed', 'account update user');
      builder.message('works');
      builder.add('failed', 'user login');
      builder.message('500 on submit');
      builder.message('second line');
      builder.add('pending', 'user can logout');

      expect(builder.items).to.eql([
        { title: 'account update user', status: 'passed', message: 'works' },
        { title: 'user login', status: 'failed', message: '500 on submit\nsecond line' },
        { title: 'user can logout', status: 'skipped' },
      ]);
    });

    it('sets suite for the following items', () => {
      const builder = new ChecklistBuilder();
      builder.add('passed', 'no suite');
      builder.setSuite('Auth');
      builder.add('passed', 'login');

      expect(builder.items[0]).to.not.have.property('suite_title');
      expect(builder.items[1].suite_title).to.equal('Auth');
    });

    it('rejects a message without an item and an empty title', () => {
      const builder = new ChecklistBuilder();
      expect(() => builder.message('lost')).to.throw('--message must follow an item');
      expect(() => builder.add('passed', '  ')).to.throw('can not be empty');
    });
  });

  describe('parseChecklist', () => {
    it('parses markers, suites and messages', () => {
      const items = parseChecklist(
        [
          '# Release checklist',
          '',
          '## Account',
          '- [x] account update user',
          '- [!] user login',
          '  500 on submit',
          '  see logs',
          '* [-] delete account',
          '',
          '## Session',
          '- [ ] user can logout',
          '- [X] remember me',
          'some unrelated paragraph',
        ].join('\n'),
      );

      expect(items).to.eql([
        { title: 'account update user', status: 'passed', suite_title: 'Account' },
        { title: 'user login', status: 'failed', suite_title: 'Account', message: '500 on submit\nsee logs' },
        { title: 'delete account', status: 'skipped', suite_title: 'Account' },
        { title: 'user can logout', status: 'skipped', suite_title: 'Session' },
        { title: 'remember me', status: 'passed', suite_title: 'Session' },
      ]);
    });

    it('fails on an unknown marker', () => {
      expect(() => parseChecklist('- [?] what is it')).to.throw('Unknown checklist marker');
    });
  });

  describe('cli', () => {
    const server = new ServerMock({ host, port });

    before(function (done) {
      this.timeout(10000);
      server.start(done);
    });
    after(function (done) {
      this.timeout(10000);
      server.stop(done);
    });
    afterEach(() => server.reset());

    it('reports items passed as options and finishes the run', async () => {
      mockApi(server);

      const { code, stdout, stderr } = await runCli([
        'checklist',
        '--passed',
        'account update user',
        '--message',
        'works',
        '--failed',
        'user login',
        '--message',
        '500 on submit',
        '--test',
        'user can logout',
      ]);

      expect(code, stdout + stderr).to.equal(0);
      expect(server.requests({ method: 'POST', path: '/api/reporter' })).to.have.length(1);

      const tests = reportedTests(server);
      expect(tests.map(t => [t.title, t.status, t.message])).to.eql([
        ['account update user', 'passed', 'works'],
        ['user login', 'failed', '500 on submit'],
        ['user can logout', 'skipped', ''],
      ]);
      tests.forEach(t => expect(t.create).to.equal(true));

      const finish = server.requests({ method: 'PUT', path: `/api/reporter/${RUN_ID}` });
      expect(finish.map(r => r.body.status_event)).to.include('finish');
    });

    it('reports items from a markdown file into an existing run without finishing it', async () => {
      mockApi(server);
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'checklist-')), 'checklist.md');
      fs.writeFileSync(file, '## Auth\n- [x] user can login\n- [!] user can logout\n  button is missing\n');

      const { code, stdout, stderr } = await runCli(['checklist', '--from', file, '--skipped', 'extra item'], {
        TESTOMATIO_RUN: RUN_ID,
      });

      expect(code, stdout + stderr).to.equal(0);
      expect(server.requests({ method: 'POST', path: '/api/reporter' })).to.have.length(0);

      const tests = reportedTests(server);
      expect(tests.map(t => [t.suite_title, t.title, t.status, t.message])).to.eql([
        ['Auth', 'user can login', 'passed', ''],
        ['Auth', 'user can logout', 'failed', 'button is missing'],
        [undefined, 'extra item', 'skipped', ''],
      ]);

      const finish = server.requests({ method: 'PUT', path: `/api/reporter/${RUN_ID}` });
      expect(finish.filter(r => r.body.status_event === 'finish')).to.have.length(0);
    });

    it('reads a checklist from stdin', async () => {
      mockApi(server);

      const { code, stdout, stderr } = await runCli(['checklist', '--from', '-'], {}, '- [x] piped item\n');

      expect(code, stdout + stderr).to.equal(0);
      expect(reportedTests(server).map(t => t.title)).to.eql(['piped item']);
    });

    it('fails when the run can not be created', async () => {
      const { code, stdout, stderr } = await runCli(['checklist', '--passed', 'item'], { TESTOMATIO: '' });

      expect(code).to.equal(1);
      expect(stdout + stderr).to.include('Failed to create run');
    });

    it('fails when items are not reported', async () => {
      server.on({ method: 'PUT', path: `/api/reporter/${RUN_ID}`, reply: json({ uid: RUN_ID }) });
      server.on({
        method: 'POST',
        path: `/api/reporter/${RUN_ID}/testrun`,
        reply: { status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'Server error' }) },
      });

      const { code, stdout, stderr } = await runCli(['checklist', '--passed', 'item'], { TESTOMATIO_RUN: RUN_ID });

      expect(code, stdout + stderr).to.equal(1);
      expect(stdout + stderr).to.include('1 of 1 checklist item(s) were not reported');
    });

    it('fails when no items are passed', async () => {
      const { code, stdout, stderr } = await runCli(['checklist']);

      expect(code).to.equal(1);
      expect(stdout + stderr).to.include('No checklist items passed');
    });

    it('fails when --message goes before any item', async () => {
      const { code, stderr } = await runCli(['checklist', '--message', 'lost', '--passed', 'item']);

      expect(code).to.equal(1);
      expect(stderr).to.include('--message must follow an item');
    });
  });
});
