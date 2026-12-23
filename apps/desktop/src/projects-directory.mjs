import { randomBytes } from 'node:crypto';
import {
  accessSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export class ProjectsDirectoryPreferenceError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ProjectsDirectoryPreferenceError';
    this.code = code;
  }
}

function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2));
  return value;
}

export function canonicalPath(path) {
  const absolute = resolve(path);
  let existing = absolute;
  const tail = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    tail.unshift(basename(existing));
    existing = parent;
  }
  try {
    return join(realpathSync.native(existing), ...tail);
  } catch {
    return absolute;
  }
}

export function resolveDataRoot({ env = process.env, home = homedir() } = {}) {
  const explicit = env.OPENDIRECTOR_ROOT;
  if (explicit) return canonicalPath(expandHome(explicit, home));
  const isolated = env.OPENDIRECTOR_DESKTOP_DATA;
  if (isolated) return join(canonicalPath(expandHome(isolated, home)), 'workspace');
  return canonicalPath(join(home, '.opendirector'));
}

export function defaultProjectsRoot(options = {}) {
  return join(resolveDataRoot(options), 'projects');
}

export function projectsDirectoryPreferenceFile(userData) {
  return join(userData, 'projects-directory.json');
}

export function readProjectsDirectoryPreference(userData, log) {
  let raw;
  try {
    raw = readFileSync(projectsDirectoryPreferenceFile(userData), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    log?.write?.('Projects directory preference could not be read\n');
    throw new ProjectsDirectoryPreferenceError(
      'Project save directory preference could not be read.',
      'projects_directory_preference_unreadable',
    );
  }
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
        typeof value.path !== 'string' || !value.path || value.path.includes('\0') ||
        !isAbsolute(value.path)) {
      throw new Error('invalid preference');
    }
    return resolve(value.path);
  } catch {
    log?.write?.('Projects directory preference is invalid\n');
    throw new ProjectsDirectoryPreferenceError(
      'Project save directory preference is invalid.',
      'projects_directory_preference_invalid',
    );
  }
}

export function writeProjectsDirectoryPreference(userData, path, log) {
  const file = projectsDirectoryPreferenceFile(userData);
  const temporary = join(userData, `.projects-directory-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const payload = Buffer.from(JSON.stringify({ version: 1, path }, null, 2) + '\n', 'utf8');
  let descriptor;
  try {
    mkdirSync(userData, { recursive: true });
    descriptor = openSync(temporary, 'wx', 0o600);
    let offset = 0;
    while (offset < payload.length) {
      offset += writeSync(descriptor, payload, offset, payload.length - offset);
    }
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, file);
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch {}
    }
    try { unlinkSync(temporary); } catch {}
    log?.write?.(`Projects directory preference could not be saved: ${error.code ?? 'error'}\n`);
    throw error;
  }
}

export function clearProjectsDirectoryPreference(userData, log) {
  try {
    unlinkSync(projectsDirectoryPreferenceFile(userData));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    log?.write?.(`Projects directory preference could not be cleared: ${error.code ?? 'error'}\n`);
    throw error;
  }
}

export function validateProjectsDirectory(candidate) {
  if (typeof candidate !== 'string' || !candidate || candidate.includes('\0') || !isAbsolute(candidate)) {
    throw new ProjectsDirectoryPreferenceError('Project save directory must be an absolute path.', 'projects_directory_not_absolute');
  }
  let stats;
  try {
    stats = lstatSync(candidate);
  } catch {
    throw new ProjectsDirectoryPreferenceError('Project save directory is missing.', 'projects_directory_missing');
  }
  if (stats.isSymbolicLink()) {
    throw new ProjectsDirectoryPreferenceError('Project save directory cannot be a symbolic link.', 'projects_directory_symlink');
  }
  if (!stats.isDirectory()) {
    throw new ProjectsDirectoryPreferenceError('Project save directory must be a regular folder.', 'projects_directory_not_directory');
  }
  const canonical = canonicalPath(candidate);
  try {
    if (!statSync(canonical).isDirectory()) throw new Error('not a directory');
    const mode = constants.W_OK | (process.platform === 'win32' ? 0 : constants.X_OK);
    accessSync(canonical, mode);
  } catch {
    throw new ProjectsDirectoryPreferenceError('Project save directory is not writable.', 'projects_directory_not_writable');
  }
  return canonical;
}

export function sharedWorkspaceProjectsRoot(userData, log) {
  let raw;
  try {
    raw = readFileSync(join(userData, 'project-location.json'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') log?.write?.('Shared workspace preference could not be read\n');
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.initialize : parsed;
    if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) return null;
    return join(validateProjectsDirectory(value), 'projects');
  } catch (error) {
    if (error?.name !== 'ProjectsDirectoryPreferenceError') log?.write?.('Shared workspace preference is invalid\n');
    return null;
  }
}

export function resolveProjectsDirectoryDefaults({ envDefaultRoot, saved, hostDefaultRoot, userData, log }) {
  const defaultRoot = hostDefaultRoot || sharedWorkspaceProjectsRoot(userData, log) || envDefaultRoot;
  if (typeof saved !== 'string' || !saved || saved !== defaultRoot) {
    return { defaultRoot, saved };
  }
  if (!userData) return { defaultRoot, saved };
  try {
    clearProjectsDirectoryPreference(userData, log);
  } catch {
    return { defaultRoot, saved };
  }
  return { defaultRoot, saved: null };
}

export function projectsDirectoryRootsFromFolders(folders) {
  const workspace = folders?.OPENDIRECTOR_ROOT;
  if (!workspace || typeof workspace.current !== 'string' || !workspace.current ||
      !isAbsolute(workspace.current)) return null;
  const defaultRoot = join(workspace.current, 'projects');
  const override = typeof workspace.projectsRoot === 'string' && workspace.projectsRoot &&
    isAbsolute(workspace.projectsRoot) ? workspace.projectsRoot : null;
  return { defaultRoot, active: override ?? defaultRoot };
}

export function resolveProjectsDirectoryState({ folders, envDefaultRoot, saved, userData, log }) {
  const roots = projectsDirectoryRootsFromFolders(folders);
  if (!roots) return null;
  const defaults = resolveProjectsDirectoryDefaults({
    envDefaultRoot, saved, hostDefaultRoot: roots.defaultRoot, userData, log,
  });
  return { defaultRoot: defaults.defaultRoot, saved: defaults.saved, active: roots.active };
}

export function projectsDirectorySnapshot({ active, saved, defaultRoot }) {
  const configured = typeof saved === 'string' && saved ? saved : null;
  const pending = configured ?? defaultRoot;
  return {
    current: active,
    pending,
    configured: configured !== null,
    defaultPath: defaultRoot,
    restartRequired: pending !== active,
  };
}

export async function chooseProjectsDirectory({
  dialog, window, userData, defaultRoot, active, saved, text, log,
}) {
  const snapshot = () => projectsDirectorySnapshot({ active, saved, defaultRoot });
  const defaultPath = [saved, active, defaultRoot].find(value => value && existsSync(value));
  let result;
  try {
    result = await dialog.showOpenDialog(window, {
      title: text?.projectDirectoryTitle,
      buttonLabel: text?.projectDirectoryButton,
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory'],
    });
  } catch (error) {
    log?.write?.(`Projects directory dialog failed: ${error.code ?? 'error'}\n`);
    return { status: 'failed', saved, snapshot: snapshot() };
  }
  if (!result || result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
    return { status: 'cancelled', saved, snapshot: snapshot() };
  }
  let canonical;
  try {
    canonical = validateProjectsDirectory(result.filePaths[0]);
  } catch {
    log?.write?.('Projects directory selection was rejected\n');
    return { status: 'invalid', saved, snapshot: snapshot() };
  }
  try {
    if (canonical === defaultRoot) {
      clearProjectsDirectoryPreference(userData, log);
      return {
        status: 'saved',
        saved: null,
        snapshot: projectsDirectorySnapshot({ active, saved: null, defaultRoot }),
      };
    }
    writeProjectsDirectoryPreference(userData, canonical, log);
    return {
      status: 'saved',
      saved: canonical,
      snapshot: projectsDirectorySnapshot({ active, saved: canonical, defaultRoot }),
    };
  } catch {
    return { status: 'failed', saved, snapshot: snapshot() };
  }
}

export function restoreDefaultProjectsDirectory({ userData, defaultRoot, active, saved, log }) {
  try {
    clearProjectsDirectoryPreference(userData, log);
  } catch {
    return {
      status: 'failed',
      saved,
      snapshot: projectsDirectorySnapshot({ active, saved, defaultRoot }),
    };
  }
  return {
    status: 'saved',
    saved: null,
    snapshot: projectsDirectorySnapshot({ active, saved: null, defaultRoot }),
  };
}

const ERROR_KEYS = {
  projects_directory_preference_unreadable: 'projectDirectoryErrorPreferenceUnreadable',
  projects_directory_preference_invalid: 'projectDirectoryErrorPreferenceInvalid',
  projects_directory_preference_save_failed: 'projectDirectoryErrorSave',
  projects_directory_not_absolute: 'projectDirectoryErrorInvalid',
  projects_directory_invalid: 'projectDirectoryErrorInvalid',
  projects_directory_missing: 'projectDirectoryErrorMissing',
  projects_directory_not_directory: 'projectDirectoryErrorNotDirectory',
  projects_directory_not_writable: 'projectDirectoryErrorNotWritable',
  projects_directory_symlink: 'projectDirectoryErrorSymlink',
};

export function isProjectsDirectoryError(error) {
  return typeof error?.code === 'string' && error.code in ERROR_KEYS;
}

export function projectsDirectoryErrorMessage(error, text) {
  const key = ERROR_KEYS[error?.code] ?? 'projectDirectoryErrorInvalid';
  return text?.[key] ?? text?.projectDirectoryErrorInvalid ?? '';
}

export async function recoverProjectsDirectory({
  error, dialog, window, userData, defaultRoot, active, saved, text, log,
}) {
  let currentError = error;
  let currentSaved = saved;
  while (true) {
    const choice = await dialog.showMessageBox(window, {
      type: 'error',
      message: text.projectDirectoryInvalidTitle,
      detail: `${projectsDirectoryErrorMessage(currentError, text)}\n${text.projectDirectoryRecoveryHint}`,
      buttons: [text.projectDirectoryChooseAnother, text.projectDirectoryRestoreDefault, text.quit],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (choice?.response === 0) {
      const result = await chooseProjectsDirectory({
        dialog, window, userData, defaultRoot, active, saved: currentSaved, text, log,
      });
      currentSaved = result.saved;
      if (result.status === 'saved') return { action: 'relaunch', saved: currentSaved };
      if (result.status === 'cancelled') continue;
      currentError = new ProjectsDirectoryPreferenceError(
        result.status === 'invalid' ? 'Project save directory is invalid.' : 'Project save directory could not be saved.',
        result.status === 'invalid' ? 'projects_directory_invalid' : 'projects_directory_preference_save_failed',
      );
      continue;
    }
    if (choice?.response === 1) {
      const result = restoreDefaultProjectsDirectory({
        userData, defaultRoot, active, saved: currentSaved, log,
      });
      currentSaved = result.saved;
      if (result.status === 'saved') return { action: 'relaunch', saved: currentSaved };
      currentError = new ProjectsDirectoryPreferenceError(
        'Project save directory preference could not be saved.',
        'projects_directory_preference_save_failed',
      );
      continue;
    }
    return { action: 'quit', saved: currentSaved };
  }
}
