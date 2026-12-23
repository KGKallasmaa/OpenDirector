import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  chooseProjectsDirectory, clearProjectsDirectoryPreference, defaultProjectsRoot, isProjectsDirectoryError,
  ProjectsDirectoryPreferenceError, projectsDirectoryErrorMessage, projectsDirectoryPreferenceFile, projectsDirectorySnapshot,
  projectsDirectoryRootsFromFolders,
  readProjectsDirectoryPreference, recoverProjectsDirectory, resolveProjectsDirectoryDefaults,
  resolveProjectsDirectoryState, restoreDefaultProjectsDirectory, sharedWorkspaceProjectsRoot,
  validateProjectsDirectory, writeProjectsDirectoryPreference,
} from '../src/projects-directory.mjs';
import { eventSchema, hostFatalError } from '../src/host.mjs';
import { messages } from '../src/locale.mjs';

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'od-projects-dir-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userData = join(root, 'userData');
  const projects = join(root, 'projects');
  await mkdir(userData);
  await mkdir(projects);
  return { root, userData, projects, log: { write() {} } };
}

test('default project directory follows the data root overrides', async t => {
  const style = await workspace(t);
  const { root } = style;
  assert.equal(defaultProjectsRoot({ env: {}, home: root }), join(root, '.opendirector', 'projects'));
  assert.equal(defaultProjectsRoot({ env: { OPENDIRECTOR_ROOT: join(root, 'custom') }, home: root }),
    join(root, 'custom', 'projects'));
  assert.equal(defaultProjectsRoot({ env: { OPENDIRECTOR_DESKTOP_DATA: join(root, 'isolated') }, home: root }),
    join(root, 'isolated', 'workspace', 'projects'));
});

test('shared workspace preference supplies effective default and avoids phantom restart', async t => {
  const style = await workspace(t);
  const { root, userData, log } = style;
  const envDefault = join(root, '.opendirector', 'projects');
  const shared = join(root, 'shared workspace');
  await mkdir(shared);
  await writeFile(join(userData, 'project-location.json'), JSON.stringify({ initialize: shared }));
  const sharedProjects = join(await realpath(shared), 'projects');
  assert.equal(sharedWorkspaceProjectsRoot(userData, log), sharedProjects);
  const defaults = resolveProjectsDirectoryDefaults({ envDefaultRoot: envDefault, saved: null, userData, log });
  assert.equal(defaults.defaultRoot, sharedProjects);
  assert.equal(defaults.saved, null);
  const snapshot = projectsDirectorySnapshot({
    active: defaults.defaultRoot, saved: defaults.saved, defaultRoot: defaults.defaultRoot,
  });
  assert.equal(snapshot.current, sharedProjects);
  assert.equal(snapshot.pending, sharedProjects);
  assert.equal(snapshot.configured, false);
  assert.equal(snapshot.restartRequired, false);
  const sameAsDefault = resolveProjectsDirectoryDefaults({
    envDefaultRoot: envDefault, saved: sharedProjects, userData, log,
  });
  assert.equal(sameAsDefault.saved, null);
  const hostDefault = join(root, 'host default', 'projects');
  const hostDefaults = resolveProjectsDirectoryDefaults({
    envDefaultRoot: envDefault, saved: null, hostDefaultRoot: hostDefault, userData, log,
  });
  assert.equal(hostDefaults.defaultRoot, hostDefault);
  await writeFile(join(userData, 'project-location.json'), 'false');
  assert.equal(sharedWorkspaceProjectsRoot(userData, log), null);
  const fallback = resolveProjectsDirectoryDefaults({ envDefaultRoot: envDefault, saved: null, userData, log });
  assert.equal(fallback.defaultRoot, envDefault);
});

test('host folder snapshot refreshes roots after a shared-folder live switch', async t => {
  const style = await workspace(t);
  const { root, userData, log } = style;
  const envDefault = join(root, '.opendirector', 'projects');
  const live = join(root, 'live shared');
  const liveProjects = join(live, 'projects');
  const custom = join(root, 'custom projects');
  const options = { envDefaultRoot: envDefault, userData, log };

  const overrideActive = resolveProjectsDirectoryState({
    ...options, saved: custom,
    folders: { OPENDIRECTOR_ROOT: { current: live, next: live, projectsRoot: custom } },
  });
  assert.deepEqual(overrideActive, { defaultRoot: liveProjects, saved: custom, active: custom });
  assert.deepEqual(projectsDirectoryRootsFromFolders({
    OPENDIRECTOR_ROOT: { current: live, projectsRoot: custom },
  }), { defaultRoot: liveProjects, active: custom });

  const overrideInactive = resolveProjectsDirectoryState({
    ...options, saved: null,
    folders: { OPENDIRECTOR_ROOT: { current: live, next: live } },
  });
  assert.deepEqual(overrideInactive, { defaultRoot: liveProjects, saved: null, active: liveProjects });
  assert.deepEqual(projectsDirectoryRootsFromFolders({
    OPENDIRECTOR_ROOT: { current: live },
  }), { defaultRoot: liveProjects, active: liveProjects });
  const snapshot = projectsDirectorySnapshot({
    active: overrideInactive.active, saved: overrideInactive.saved, defaultRoot: overrideInactive.defaultRoot,
  });
  assert.equal(snapshot.current, liveProjects);
  assert.equal(snapshot.pending, liveProjects);
  assert.equal(snapshot.defaultPath, liveProjects);
  assert.equal(snapshot.configured, false);
  assert.equal(snapshot.restartRequired, false);

  const pendingOverride = resolveProjectsDirectoryState({
    ...options, saved: custom,
    folders: { OPENDIRECTOR_ROOT: { current: live, next: live } },
  });
  assert.deepEqual(pendingOverride, { defaultRoot: liveProjects, saved: custom, active: liveProjects });
  const pendingSnapshot = projectsDirectorySnapshot({
    active: pendingOverride.active, saved: pendingOverride.saved, defaultRoot: pendingOverride.defaultRoot,
  });
  assert.equal(pendingSnapshot.current, liveProjects);
  assert.equal(pendingSnapshot.pending, custom);
  assert.equal(pendingSnapshot.configured, true);
  assert.equal(pendingSnapshot.restartRequired, true);

  const savedEqualsDefault = resolveProjectsDirectoryState({
    ...options, saved: liveProjects,
    folders: { OPENDIRECTOR_ROOT: { current: live, next: live, projectsRoot: liveProjects } },
  });
  assert.deepEqual(savedEqualsDefault, { defaultRoot: liveProjects, saved: null, active: liveProjects });
  const defaultSnapshot = projectsDirectorySnapshot({
    active: savedEqualsDefault.active, saved: savedEqualsDefault.saved, defaultRoot: savedEqualsDefault.defaultRoot,
  });
  assert.equal(defaultSnapshot.configured, false);
  assert.equal(defaultSnapshot.restartRequired, false);
  assert.equal(defaultSnapshot.pending, liveProjects);

  assert.equal(resolveProjectsDirectoryState({ ...options, saved: null, folders: {} }), null);
  assert.equal(projectsDirectoryRootsFromFolders({
    OPENDIRECTOR_ROOT: { current: 'relative/folder' },
  }), null);
});

test('saved directory equal to a new shared default is cleared and stays cleared after another live switch', async t => {
  const style = await workspace(t);
  const { root, userData, log } = style;
  const envDefault = join(root, '.opendirector', 'projects');
  const live = join(root, 'live shared');
  await mkdir(live);
  const liveProjects = join(await realpath(live), 'projects');
  writeProjectsDirectoryPreference(userData, liveProjects, log);
  assert.equal(readProjectsDirectoryPreference(userData, log), liveProjects);
  const normalized = resolveProjectsDirectoryState({
    envDefaultRoot: envDefault, userData, log, saved: liveProjects,
    folders: { OPENDIRECTOR_ROOT: { current: live, next: live, projectsRoot: liveProjects } },
  });
  assert.deepEqual(normalized, { defaultRoot: liveProjects, saved: null, active: liveProjects });
  assert.equal(readProjectsDirectoryPreference(userData, log), null);
  await assert.rejects(readFile(projectsDirectoryPreferenceFile(userData), 'utf8'), { code: 'ENOENT' });

  const nextShared = join(root, 'next shared');
  await mkdir(nextShared);
  const nextProjects = join(await realpath(nextShared), 'projects');
  const next = resolveProjectsDirectoryState({
    envDefaultRoot: envDefault, userData, log, saved: readProjectsDirectoryPreference(userData, log),
    folders: { OPENDIRECTOR_ROOT: { current: nextShared, next: nextShared } },
  });
  assert.deepEqual(next, { defaultRoot: nextProjects, saved: null, active: nextProjects });
  const snapshot = projectsDirectorySnapshot({
    active: next.active, saved: next.saved, defaultRoot: next.defaultRoot,
  });
  assert.equal(snapshot.configured, false);
  assert.equal(snapshot.pending, nextProjects);
  assert.equal(snapshot.restartRequired, false);
});

test('failed preference cleanup keeps the saved directory in memory', async t => {
  const style = await workspace(t);
  const { root, userData } = style;
  const defaultRoot = join(root, '.opendirector', 'projects');
  await mkdir(projectsDirectoryPreferenceFile(userData), { recursive: true });
  const messages = [];
  const log = { write(value) { messages.push(value); } };
  const resolved = resolveProjectsDirectoryDefaults({
    envDefaultRoot: defaultRoot, saved: defaultRoot, userData, log,
  });
  assert.deepEqual(resolved, { defaultRoot, saved: defaultRoot });
  assert.ok(messages.some(line => line.includes('could not be cleared')));
});

test('project directory preference round-trips with private permissions and atomic cleanup', async t => {
  const style = await workspace(t);
  const { root, userData, projects, log } = style;
  assert.equal(readProjectsDirectoryPreference(userData, log), null);
  const canonical = await realpath(projects);
  writeProjectsDirectoryPreference(userData, canonical, log);
  assert.equal(readProjectsDirectoryPreference(userData, log), canonical);
  assert.deepEqual(await readdir(userData), ['projects-directory.json']);
  if (process.platform !== 'win32') {
    assert.equal((await stat(projectsDirectoryPreferenceFile(userData))).mode & 0o777, 0o600);
  }
  clearProjectsDirectoryPreference(userData, log);
  assert.equal(readProjectsDirectoryPreference(userData, log), null);
  await writeFile(projectsDirectoryPreferenceFile(userData), '{broken', 'utf8');
  assert.throws(() => readProjectsDirectoryPreference(userData, log), ProjectsDirectoryPreferenceError);
});

test('canceling the directory picker leaves the saved preference untouched', async t => {
  const style = await workspace(t);
  const { root, userData, projects, log } = style;
  const defaultRoot = join(root, '.opendirector', 'projects');
  writeProjectsDirectoryPreference(userData, await realpath(projects), log);
  const before = await readFile(projectsDirectoryPreferenceFile(userData), 'utf8');
  const calls = [];
  const result = await chooseProjectsDirectory({
    dialog: {
      async showOpenDialog(window, options) {
        calls.push([window, options]);
        return { canceled: true, filePaths: [] };
      },
    },
    window: { id: 1 }, userData, defaultRoot, active: defaultRoot, saved: await realpath(projects),
    text: { projectDirectoryTitle: 'Title', projectDirectoryButton: 'Choose' }, log,
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.saved, await realpath(projects));
  assert.deepEqual(result.snapshot, {
    current: defaultRoot, pending: await realpath(projects), configured: true,
    defaultPath: defaultRoot, restartRequired: true,
  });
  assert.equal(await readFile(projectsDirectoryPreferenceFile(userData), 'utf8'), before);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1].properties, ['openDirectory', 'createDirectory']);
});

test('choosing, restoring default and rejecting invalid folders keep prior settings intact', async t => {
  const style = await workspace(t);
  const { root, userData, projects, log } = style;
  const defaultRoot = join(root, '.opendirector', 'projects');
  await mkdir(defaultRoot, { recursive: true });
  const chosen = join(root, 'chosen projects');
  await mkdir(chosen);
  const canonicalChosen = await realpath(chosen);
  let nextSelection = chosen;
  let defaultPath;
  const dialog = {
    async showOpenDialog(_window, options) {
      defaultPath = options.defaultPath;
      return { canceled: false, filePaths: [nextSelection] };
    },
  };
  const selected = await chooseProjectsDirectory({
    dialog, window: {}, userData, defaultRoot, active: defaultRoot, saved: null, text: {}, log,
  });
  assert.equal(selected.status, 'saved');
  assert.equal(defaultPath, defaultRoot);
  assert.equal(selected.saved, canonicalChosen);
  assert.equal(selected.snapshot.pending, canonicalChosen);
  assert.equal(selected.snapshot.current, defaultRoot);
  assert.equal(selected.snapshot.configured, true);
  assert.equal(selected.snapshot.restartRequired, true);
  assert.equal(readProjectsDirectoryPreference(userData, log), canonicalChosen);
  const before = await readFile(projectsDirectoryPreferenceFile(userData), 'utf8');

  const occupied = join(root, 'not a folder');
  await writeFile(occupied, 'file');
  nextSelection = occupied;
  const invalid = await chooseProjectsDirectory({
    dialog, window: {}, userData, defaultRoot, active: canonicalChosen,
    saved: canonicalChosen, text: {}, log,
  });
  assert.equal(invalid.status, 'invalid');
  assert.equal(invalid.saved, canonicalChosen);
  assert.equal(await readFile(projectsDirectoryPreferenceFile(userData), 'utf8'), before);

  if (process.platform !== 'win32') {
    const link = join(root, 'linked folder');
    await symlink(chosen, link, 'dir');
    assert.throws(() => validateProjectsDirectory(link), ProjectsDirectoryPreferenceError);
  }

  nextSelection = defaultRoot;
  const resetBySelection = await chooseProjectsDirectory({
    dialog, window: {}, userData, defaultRoot, active: canonicalChosen,
    saved: canonicalChosen, text: {}, log,
  });
  assert.equal(resetBySelection.status, 'saved');
  assert.equal(resetBySelection.saved, null);
  assert.equal(resetBySelection.snapshot.pending, defaultRoot);
  assert.equal(resetBySelection.snapshot.configured, false);
  assert.equal(resetBySelection.snapshot.restartRequired, true);
  assert.equal(readProjectsDirectoryPreference(userData, log), null);

  writeProjectsDirectoryPreference(userData, canonicalChosen, log);
  const restored = restoreDefaultProjectsDirectory({
    userData, defaultRoot, active: canonicalChosen, saved: canonicalChosen, log,
  });
  assert.equal(restored.status, 'saved');
  assert.equal(restored.saved, null);
  assert.equal(restored.snapshot.pending, defaultRoot);
  assert.equal(restored.snapshot.current, canonicalChosen);
  assert.equal(restored.snapshot.restartRequired, true);
  assert.equal(readProjectsDirectoryPreference(userData, log), null);
  assert.equal(restoreDefaultProjectsDirectory({
    userData, defaultRoot, active: defaultRoot, saved: null, log,
  }).snapshot.restartRequired, false);
});

test('project directory errors map to stable localized messages in both languages', () => {
  const codes = [
    'projects_directory_preference_unreadable', 'projects_directory_preference_invalid',
    'projects_directory_preference_save_failed', 'projects_directory_not_absolute',
    'projects_directory_missing', 'projects_directory_not_directory',
    'projects_directory_not_writable', 'projects_directory_symlink', 'projects_directory_invalid',
  ];
  for (const code of codes) {
    assert.equal(isProjectsDirectoryError({ code }), true);
    const english = projectsDirectoryErrorMessage({ code }, messages['en-US']);
    const chinese = projectsDirectoryErrorMessage({ code }, messages['zh-CN']);
    assert.ok(english && chinese, code);
    assert.doesNotMatch(english, /[\u3400-\u9fff]/);
    assert.match(chinese, /[\u3400-\u9fff]/);
  }
  assert.equal(projectsDirectoryErrorMessage({ code: 'unknown' }, messages['en-US']),
    messages['en-US'].projectDirectoryErrorInvalid);
  assert.equal(isProjectsDirectoryError(new Error('other')), false);
  assert.match(projectsDirectoryErrorMessage({ code: 'projects_directory_missing' }, messages['en-US']),
    /no longer exists/);
  assert.match(projectsDirectoryErrorMessage({ code: 'projects_directory_missing' }, messages['zh-CN']),
    /不存在/);
});

test('Host fatal events preserve project directory error codes', () => {
  const coded = eventSchema.parse({ type: 'fatal', version: 1, message: 'missing', code: 'projects_directory_missing' });
  assert.equal(hostFatalError(coded).code, 'projects_directory_missing');
  const plain = eventSchema.parse({ type: 'fatal', version: 1, message: 'other' });
  assert.equal(hostFatalError(plain).code, undefined);
  const ready = eventSchema.parse({ type: 'ready', version: 1, url: 'http://127.0.0.1:18000',
    runtime: {}, workspace: '/workspace', projectsRoot: '/custom/projects',
    defaultProjectsRoot: '/shared/projects' });
  assert.equal(ready.projectsRoot, '/custom/projects');
  assert.equal(ready.defaultProjectsRoot, '/shared/projects');
});

test('startup recovery can choose another folder, restore default, or quit without fallback', async t => {
  const style = await workspace(t);
  const { root, userData, log } = style;
  const defaultRoot = join(root, '.opendirector', 'projects');
  await mkdir(defaultRoot, { recursive: true });
  const missing = join(root, 'removed drive');
  const chosen = join(root, 'recovery projects');
  await mkdir(chosen);
  const canonicalChosen = await realpath(chosen);
  writeProjectsDirectoryPreference(userData, missing, log);
  const error = new ProjectsDirectoryPreferenceError('missing', 'projects_directory_missing');

  let boxes = [];
  const chooseDialog = {
    async showMessageBox(_window, options) { boxes.push(options); return { response: 0 }; },
    async showOpenDialog() { return { canceled: false, filePaths: [chosen] }; },
  };
  const selected = await recoverProjectsDirectory({
    error, dialog: chooseDialog, window: {}, userData, defaultRoot, active: missing, saved: missing,
    text: messages['zh-CN'], log,
  });
  assert.equal(selected.action, 'relaunch');
  assert.equal(selected.saved, canonicalChosen);
  assert.equal(readProjectsDirectoryPreference(userData, log), canonicalChosen);
  assert.equal(boxes[0].message, messages['zh-CN'].projectDirectoryInvalidTitle);
  assert.ok(boxes[0].detail.includes(messages['zh-CN'].projectDirectoryErrorMissing));
  assert.deepEqual(boxes[0].buttons, [
    messages['zh-CN'].projectDirectoryChooseAnother,
    messages['zh-CN'].projectDirectoryRestoreDefault,
    messages['zh-CN'].quit,
  ]);

  boxes = [];
  let dialogCalls = 0;
  const cancelThenRestore = {
    async showMessageBox(_window, options) {
      boxes.push(options);
      return { response: dialogCalls++ === 0 ? 0 : 1 };
    },
    async showOpenDialog() { return { canceled: true, filePaths: [] }; },
  };
  writeProjectsDirectoryPreference(userData, missing, log);
  const restored = await recoverProjectsDirectory({
    error, dialog: cancelThenRestore, window: {}, userData, defaultRoot, active: missing, saved: missing,
    text: messages['en-US'], log,
  });
  assert.equal(restored.action, 'relaunch');
  assert.equal(restored.saved, null);
  assert.equal(readProjectsDirectoryPreference(userData, log), null);
  assert.equal(boxes.length, 2);
  assert.equal(boxes[1].message, messages['en-US'].projectDirectoryInvalidTitle);
  assert.ok(boxes[1].detail.includes(messages['en-US'].projectDirectoryErrorMissing));

  const occupied = join(root, 'occupied');
  await writeFile(occupied, 'file');
  boxes = [];
  let attempts = 0;
  const invalidThenQuit = {
    async showMessageBox(_window, options) {
      boxes.push(options);
      return { response: attempts++ === 0 ? 0 : 2 };
    },
    async showOpenDialog() { return { canceled: false, filePaths: [occupied] }; },
  };
  writeProjectsDirectoryPreference(userData, missing, log);
  const before = await readFile(projectsDirectoryPreferenceFile(userData), 'utf8');
  const quit = await recoverProjectsDirectory({
    error, dialog: invalidThenQuit, window: {}, userData, defaultRoot, active: missing, saved: missing,
    text: messages['en-US'], log,
  });
  assert.equal(quit.action, 'quit');
  assert.equal(quit.saved, missing);
  assert.equal(boxes.length, 2);
  assert.ok(boxes[1].detail.includes(messages['en-US'].projectDirectoryErrorInvalid));
  assert.equal(await readFile(projectsDirectoryPreferenceFile(userData), 'utf8'), before);
});
