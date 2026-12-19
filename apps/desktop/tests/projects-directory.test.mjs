import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  chooseProjectsDirectory, clearProjectsDirectoryPreference, defaultProjectsRoot,
  ProjectsDirectoryPreferenceError, projectsDirectoryPreferenceFile, readProjectsDirectoryPreference,
  restoreDefaultProjectsDirectory, validateProjectsDirectory, writeProjectsDirectoryPreference,
} from '../src/projects-directory.mjs';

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
