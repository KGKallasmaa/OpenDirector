import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const helpers = join(desktop, 'tests', 'helpers');
const fakeHostSource = `#!/usr/bin/env node
const fs = require('fs');
const countFile = process.env.FAKE_HOST_COUNT;
const modeFile = process.env.FAKE_HOST_MODE;
const logFile = process.env.FAKE_HOST_LOG;
const log = message => { if (logFile) fs.appendFileSync(logFile, message + '\\n'); };
let count = 0;
try { count = Number(fs.readFileSync(countFile, 'utf8')) || 0; } catch {}
count += 1;
fs.writeFileSync(countFile, String(count));
log('spawn ' + count);
const readline = require('readline');
const input = readline.createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
input.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  log('recv ' + message.type + ' ' + count);
  if (message.type === 'initialize') {
    send({ type: 'starting', version: 1 });
    const mode = (() => { try { return fs.readFileSync(modeFile, 'utf8').trim(); } catch { return 'ready'; } })();
    if (mode === 'fail') {
      setTimeout(() => send({ type: 'fatal', version: 1, message: 'simulated host failure ' + count }), 50);
    } else {
      send({ type: 'ready', version: 1, url: 'http://127.0.0.1:45678/', runtime: {},
        workspace: '/tmp/opendirector-test-workspace', migrationAvailable: false });
    }
  } else if (message.type === 'shutdown') {
    log('shutdown ' + count);
    send({ type: 'shutdown-complete' });
    setTimeout(() => process.exit(0), 5);
  } else if (message.type === 'inspect') {
    send({ type: 'inspection', requestId: message.requestId, agents: 0, generations: 0, tools: 0 });
  }
});
input.on('close', () => process.exit(0));
`;

async function runScenario(scenario, { locale = 'en-US', shell = '/bin/sh' } = {}) {
  const root = await mkdtemp(join(tmpdir(), `od-startup-${scenario}-`));
  try {
    const appDir = join(root, 'app');
    await cp(join(desktop, 'src'), join(appDir, 'src'), { recursive: true });
    await symlink(join(desktop, 'node_modules'), join(appDir, 'node_modules'), 'dir');
    await mkdir(join(appDir, 'runtime', 'bin'), { recursive: true });
    await writeFile(join(appDir, 'runtime', 'manifest.json'), JSON.stringify({
      version: 1, platform: process.platform, arch: process.arch, python: 'bin/fake-python',
    }));
    const fakePython = join(appDir, 'runtime', 'bin', 'fake-python');
    await writeFile(fakePython, fakeHostSource);
    await chmod(fakePython, 0o755);
    const data = join(root, 'data');
    const home = join(root, 'home');
    await mkdir(data, { recursive: true });
    await mkdir(home, { recursive: true });
    const countFile = join(root, 'host-count');
    const modeFile = join(root, 'host-mode');
    const logFile = join(root, 'host.log');
    await writeFile(countFile, '0');
    await writeFile(modeFile, scenario === 'hidden-failure' ? 'fail' : 'ready');
    let shellPath = shell;
    if (scenario === 'quit-slow') {
      shellPath = join(root, 'slow-shell.sh');
      await writeFile(shellPath, [
        '#!/bin/sh',
        'sleep 0.4',
        "printf '__OPENDIRECTOR_PATH_START__\\nPATH=/usr/bin:/bin\\n__OPENDIRECTOR_PATH_END__\\n'",
      ].join('\n'));
      await chmod(shellPath, 0o755);
    }
    const child = spawn(process.execPath, [join(helpers, 'main-harness.mjs')], {
      cwd: root,
      env: {
        ...process.env,
        FAKE_ELECTRON_MODULE: pathToFileURL(join(helpers, 'fake-electron.mjs')).href,
        FAKE_APP_MAIN: join(appDir, 'src', 'main.mjs'),
        FAKE_SCENARIO: scenario,
        FAKE_LOCALE: locale,
        FAKE_USER_DATA: data,
        FAKE_DATA_DIR: root,
        FAKE_HOST_COUNT: countFile,
        FAKE_HOST_MODE: modeFile,
        FAKE_HOST_LOG: logFile,
        OPENDIRECTOR_DESKTOP_DATA: data,
        HOME: home,
        USERPROFILE: home,
        SHELL: shellPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const exit = await new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectExit(new Error(`Scenario ${scenario} timed out\n${stderr}`));
      }, 10_000);
      child.once('error', error => { clearTimeout(timer); rejectExit(error); });
      child.once('close', code => { clearTimeout(timer); resolveExit(code); });
    });
    if (exit !== 0) throw new Error(`Scenario ${scenario} exited ${exit}\n${stderr}\n${stdout}`);
    return JSON.parse(stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('main startup retry survives a main load failure without duplicate IPC or leaked windows', {
  skip: process.platform === 'win32',
  timeout: 20_000,
}, async () => {
  const result = await runScenario('main-load-fail');
  assert.equal(result.failedView.state, 'error');
  assert.match(result.failedView.detail, /could not start/);
  assert.doesNotMatch(result.failedView.detail, /second handler|migration:action|ERR_FAKE_LOAD_FAILED/);
  assert.doesNotMatch(result.failedView.detail, /desktop\.log/);
  assert.match(result.failedView.guidance, /Select Retry/);
  assert.ok(result.failedView.diagnostics.path.endsWith('/logs/desktop.log'));
  assert.equal(result.failedView.diagnostics.logLabel, 'Diagnostics log');
  const mainBefore = result.afterFailure.filter(window => window.kind === 'main');
  assert.equal(mainBefore.length, 1);
  assert.equal(mainBefore[0].destroyed, true);
  assert.equal(result.afterFailure.filter(window => window.kind === 'startup' && !window.destroyed).length, 1);
  assert.equal(result.mainLoaded, 'opendirector://app/');
  const liveMain = result.afterRetry.filter(window => window.kind === 'main' && !window.destroyed);
  assert.equal(liveMain.length, 1);
  assert.equal(liveMain[0].visible, true);
  assert.equal(result.afterRetry.filter(window => window.kind === 'startup' && !window.destroyed).length, 0);
  assert.equal(result.ipcHandlers.filter(channel => channel === 'migration:action').length, 1);
  assert.ok(result.hosts >= 2, JSON.stringify(result.hostLog));
  assert.ok(result.hostLog.some(line => line.includes('shutdown 1')), JSON.stringify(result.hostLog));
});

test('main startup failure presents a hidden window and closing the error state quits', {
  skip: process.platform === 'win32',
  timeout: 20_000,
}, async () => {
  const result = await runScenario('hidden-failure', { locale: 'zh-CN' });
  assert.equal(result.errorView.state, 'error');
  assert.match(result.errorView.detail, /本地服务未能启动/);
  assert.doesNotMatch(result.errorView.detail, /simulated host failure/);
  assert.doesNotMatch(result.errorView.detail, /desktop\.log/);
  assert.match(result.errorView.guidance, /重试/);
  assert.ok(result.errorView.diagnostics.path.endsWith('/logs/desktop.log'));
  assert.equal(result.errorView.diagnostics.logLabel, '诊断日志');
  assert.equal(result.presented.visible, true);
  assert.equal(result.presented.minimized, false);
  assert.ok(result.presented.showDelta > 0);
  assert.ok(result.presented.focusDelta > 0);
  assert.ok(result.presented.restoreDelta > 0);
  assert.equal(result.closePrevented, true);
  assert.equal(result.appExited, true);
  assert.ok(result.windows.every(window => window.destroyed));
  assert.ok(result.hostLog.some(line => line.includes('shutdown 1')), JSON.stringify(result.hostLog));
});

test('main quit during pending Host preparation does not spawn a Host afterwards', {
  skip: process.platform === 'win32',
  timeout: 20_000,
}, async () => {
  const result = await runScenario('quit-slow');
  assert.equal(result.appExited, true);
  assert.equal(result.hosts, 0, JSON.stringify(result.hostLog));
  assert.deepEqual(result.hostLog, []);
  assert.ok(result.windows.every(window => window.destroyed));
});
