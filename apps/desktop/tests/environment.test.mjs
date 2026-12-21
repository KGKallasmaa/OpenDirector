import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, delimiter, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildHostEnv,
  extractShellPath,
  mergePath,
  resolveHostEnv,
  resolveUserShellPath,
} from "../src/environment.mjs";
import {
  changeCommand,
  commandPath,
  findCommand,
  inspectCommand,
  readWindowsCommand,
  registerCommand,
} from "../src/command.mjs";
import { showCommandGuide } from "../src/command-guide.mjs";
import { messages } from "../src/locale.mjs";

// Environment
test('extractShellPath ignores noisy rc output and extracts exported PATH', () => {
  const output = [
    'Welcome to zsh!',
    '__OPENDIRECTOR_PATH_START__',
    'HOME=/Users/tester',
    'PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    'SHELL=/bin/zsh',
    '__OPENDIRECTOR_PATH_END__',
    'trailing noise',
  ].join('\n');
  assert.equal(extractShellPath(output), '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');
  assert.equal(extractShellPath('no markers at all'), null);
  assert.equal(extractShellPath('__OPENDIRECTOR_PATH_START__\nHOME=/tmp\n__OPENDIRECTOR_PATH_END__'), null);
});

test('mergePath deduplicates entries while preserving precedence across platforms', () => {
  assert.equal(
    mergePath(['/app/bin', '/opt/homebrew/bin:/app/bin:/usr/bin', undefined, '', '/usr/bin:/bin'], { platform: 'darwin' }),
    '/app/bin:/opt/homebrew/bin:/usr/bin:/bin',
  );
  assert.equal(
    mergePath(['C:\\App\\bin', 'C:\\Tools;c:\\app\\bin;C:\\Windows\\System32', 'C:\\TOOLS'], { platform: 'win32' }),
    'C:\\App\\bin;C:\\Tools;C:\\Windows\\System32',
  );
});

test('buildHostEnv avoids undefined PATH and normalizes Windows Path casing', () => {
  const posixEnv = buildHostEnv({
    runtimeBin: '/app/runtime/bin',
    workspace: '/tmp/workspace',
    platform: 'darwin',
    env: { HOME: '/Users/tester' },
    userPath: '/opt/homebrew/bin:/usr/bin',
  });
  assert.equal(posixEnv.OPENDIRECTOR_ROOT, '/tmp/workspace');
  assert.equal(posixEnv.PATH, '/app/runtime/bin:/opt/homebrew/bin:/usr/bin');
  assert.equal(posixEnv.PATH.includes('undefined'), false);

  const winEnv = buildHostEnv({
    runtimeBin: 'C:\\App\\bin',
    workspace: 'C:\\Workspace',
    platform: 'win32',
    env: { Path: 'C:\\Tools;C:\\Windows\\System32', PATH: 'C:\\Extra' },
  });
  const pathKeys = Object.keys(winEnv).filter(key => key.toLowerCase() === 'path');
  assert.equal(pathKeys.length, 1);
  assert.equal(winEnv[pathKeys[0]], 'C:\\App\\bin;C:\\Tools;C:\\Windows\\System32;C:\\Extra');
});

test('resolveUserShellPath skips shell probing on Windows', async () => {
  let called = false;
  const result = await resolveUserShellPath({
    platform: 'win32',
    probe: async () => { called = true; return ''; },
  });
  assert.equal(result, null);
  assert.equal(called, false);
});

test('resolveUserShellPath falls back from interactive to login shell and logs on total failure', async () => {
  const attempts = [];
  const resolved = await resolveUserShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    probe: async (shell, args) => {
      attempts.push([shell, args[0]]);
      if (args[0] === '-ilc') throw new Error('timed out');
      return '__OPENDIRECTOR_PATH_START__\nPATH=/opt/homebrew/bin:/usr/bin\n__OPENDIRECTOR_PATH_END__\n';
    },
  });
  assert.equal(resolved, '/opt/homebrew/bin:/usr/bin');
  assert.deepEqual(attempts, [['/bin/zsh', '-ilc'], ['/bin/zsh', '-lc']]);

  const logs = [];
  const failed = await resolveUserShellPath({
    platform: 'linux',
    env: { SHELL: '/bin/sh' },
    probe: async () => { throw new Error('boom'); },
    log: { write: line => logs.push(line) },
  });
  assert.equal(failed, null);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /boom/);
});

test('resolveHostEnv inherits user shell PATH under Finder-like minimal PATH for split-dir shebang CLIs', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'od-env-gate-'));
  const runtimeBin = join(root, 'runtime-bin');
  const cliDir = join(root, 'cli-bin');
  const interpDir = join(root, 'interp-bin');
  const shellHome = join(root, 'home');
  const workspace = join(root, 'workspace');
  try {
    for (const dir of [runtimeBin, cliDir, interpDir, shellHome, workspace]) {
      await mkdir(dir, { recursive: true });
    }
    const interp = join(interpDir, 'od-fake-node');
    await writeFile(interp, '#!/bin/sh\necho "interp-ok:$1"\n', 'utf8');
    await chmod(interp, 0o755);

    const cli = join(cliDir, 'pi');
    await writeFile(cli, '#!/usr/bin/env od-fake-node\n', 'utf8');
    await chmod(cli, 0o755);

    const profile = `echo "rc banner noise"\nexport PATH="${cliDir}:${interpDir}:$PATH"\n`;
    for (const file of ['.zshrc', '.zprofile', '.profile', '.bashrc', '.bash_profile']) {
      await writeFile(join(shellHome, file), profile, 'utf8');
    }

    const minimalPath = '/usr/bin:/bin:/usr/sbin:/sbin';
    const brokenRun = spawnSync(cli, ['--version'], {
      env: { PATH: `${runtimeBin}:${minimalPath}` },
      encoding: 'utf8',
    });
    assert.equal(brokenRun.status, 127);

    const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
    const hostEnv = await resolveHostEnv({
      runtimeBin,
      workspace,
      platform: process.platform,
      env: {
        HOME: shellHome,
        ZDOTDIR: shellHome,
        ENV: join(shellHome, '.profile'),
        SHELL: shell,
        PATH: minimalPath,
      },
      timeoutMs: 5000,
    });
    assert.equal(hostEnv.PATH.split(':')[0], runtimeBin);
    assert.equal(hostEnv.PATH.split(':').includes(cliDir), true);
    assert.equal(hostEnv.PATH.split(':').includes(interpDir), true);

    const inheritedRun = spawnSync(cli, ['--version'], {
      env: hostEnv,
      encoding: 'utf8',
    });
    assert.equal(inheritedRun.status, 0, inheritedRun.stderr);
    assert.match(inheritedRun.stdout, /^interp-ok:/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Command guide
const windows = process.platform === 'win32';
const bundled = windows
  ? ['OpenDirector', 'resources', 'runtime', 'bin', 'opendirector.cmd']
  : ['OpenDirector.app', 'Contents', 'Resources', 'runtime', 'bin', 'opendirector'];

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'od-command-guide-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = commandPath(directory);
  const launcher = join(directory, 'current', ...bundled);
  await mkdir(dirname(launcher), { recursive: true });
  await writeFile(launcher, 'launcher');
  await chmod(launcher, 0o755);
  return { directory, destination, launcher };
}

test('Repairs an old Desktop launcher and removes the command', async t => {
  const options = await fixture(t);
  const oldLauncher = join(options.directory, 'old', ...bundled);
  await registerCommand({ ...options, launcher: oldLauncher });
  const outdated = await inspectCommand(options);
  assert.equal(outdated.status, 'outdated');
  assert.equal(outdated.entry.target, oldLauncher);
  await changeCommand(options, 'repair', outdated);
  const repaired = await inspectCommand(options);
  assert.equal(repaired.status, 'installed');
  assert.equal(repaired.entry.target, options.launcher);
  await changeCommand(options, 'remove', repaired);
  assert.equal((await inspectCommand(options)).status, 'missing');
  assert.equal(await readFile(options.launcher, 'utf8'), 'launcher');
});

test('Preserves an unrelated command that replaces the confirmed Desktop entry', async t => {
  const options = await fixture(t);
  await registerCommand(options);
  const installed = await inspectCommand(options);
  await rm(options.destination);
  await writeFile(options.destination, 'external installation');
  await assert.rejects(changeCommand(options, 'remove', installed), /command_changed/);
  assert.equal((await inspectCommand(options)).status, 'occupied');
  assert.equal(await readFile(options.destination, 'utf8'), 'external installation');
});

test('Shows the command taking precedence and honors PATH order', async t => {
  const options = await fixture(t);
  await registerCommand(options);
  const other = commandPath(join(options.directory, 'external'));
  await mkdir(dirname(other), { recursive: true });
  await writeFile(other, 'external installation', { mode: 0o755 });
  const search = [dirname(other), dirname(options.destination)].join(delimiter);
  assert.equal(await findCommand(search, '.EXE;.CMD'), other);
  await rm(other);
  assert.equal(await findCommand(search, '.EXE;.CMD'), options.destination);
});

for (const [locale, text] of Object.entries(messages)) {
  test(`Desktop command guide installs and removes in ${locale}`, async t => {
    const options = await fixture(t);
    const responses = ['install', 'remove', 'close'];
    const dialogs = [];
    await showCommandGuide({
      ...options,
      text,
      env: { HOME: options.directory, USERPROFILE: options.directory },
      show: async dialog => {
        dialogs.push(dialog);
        const response = dialog.buttons.indexOf(text[responses.shift()]);
        assert.notEqual(response, -1);
        return { response };
      },
    });
    assert.deepEqual(dialogs.map(dialog => dialog.message), [
      text.commandMissing, text.commandInstalled, text.commandMissing,
    ]);
    assert.ok(dialogs[1].detail.includes(options.destination));
    assert.ok(dialogs[1].detail.includes(options.launcher));
    assert.ok(dialogs[1].buttons.includes(text.repair));
    assert.equal((await inspectCommand(options)).status, 'missing');
  });
}

test('Windows inspection accepts only a complete, bounded wrapper and releases the file', async t => {
  const { directory, launcher } = await fixture(t);
  const path = join(directory, 'command.cmd');
  const wrapper = '@"' + launcher + '" %*\r\n';
  await writeFile(path, wrapper);
  assert.equal((await readWindowsCommand(path)).target, launcher);
  await writeFile(path, wrapper + 'echo unrelated\r\n');
  assert.equal((await readWindowsCommand(path)).target, null);
  await writeFile(path, '@"' + 'x'.repeat(4096) + '" %*\r\n');
  assert.equal((await readWindowsCommand(path)).target, null);
  await rm(path);
  await mkdir(path);
  assert.equal((await readWindowsCommand(path)).target, null);
});

test('project home changes on restart and reset leaves existing directories alone', async t => {
  const { projectLocation } = await import('../src/project-location.mjs');
  const data = await mkdtemp(join(tmpdir(), 'od-location-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const home = join(data, 'studio');
  await mkdir(home);
  const first = projectLocation(data);
  assert.equal(first.active, undefined);
  assert.equal(first.save(home).pending, true);
  assert.equal(first.active, undefined);
  const reopened = projectLocation(data);
  assert.equal(reopened.active, home);
  assert.equal(reopened.save(null).pending, true);
  assert.equal(projectLocation(data).active, undefined);
  await writeFile(join(home, 'still-here'), 'ok');
  assert.throws(() => first.save(join(home, 'still-here')));
});

test('an offline project drive or corrupt preference requires a choice before startup', async t => {
  const { projectLocation, startupLocation } = await import('../src/project-location.mjs');
  const { messages } = await import('../src/locale.mjs');
  const data = await mkdtemp(join(tmpdir(), 'od-recovery-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const drive = join(data, 'drive');
  const other = join(data, 'other');
  await mkdir(drive);
  await mkdir(other);
  const prompt = (...answers) => startupLocation(data, {
    showMessageBox: async ({ cancelId }) => {
      assert.equal(cancelId, 3);
      assert.ok(answers.length);
      return { response: answers.shift() };
    },
    showOpenDialog: async () => answers.shift(),
  }, messages['en-US']);
  assert.equal((await prompt()).active, undefined);
  projectLocation(data).save(drive);
  await rm(drive, { recursive: true });
  assert.equal(await prompt(1, { canceled: true }, 3), null);
  assert.equal(projectLocation(data).snapshot().unavailable, true);
  assert.equal((await prompt(1, { filePaths: [other] })).active, other);
  const opened = projectLocation(data);
  assert.equal(opened.active, other);
  const state = join(other, '.opendirector');
  await mkdir(state);
  await writeFile(join(state, 'catalog.sqlite3'), 'original');
  opened.opened();
  assert.equal((await prompt()).active, other);
  await rm(state, { recursive: true });
  assert.equal(await prompt(3), null);
  assert.equal(projectLocation(data).snapshot().unavailable, true);
  await mkdir(state);
  await writeFile(join(state, 'catalog.sqlite3'), 'restored');
  assert.equal((await prompt()).active, other);
  await writeFile(join(data, 'project-location.json'), 'false');
  assert.equal(await prompt(3), null);
  await writeFile(join(data, 'project-location.json'), '{');
  assert.equal((await prompt(2)).active, undefined);
  assert.equal(projectLocation(data).snapshot().unavailable, false);
});
