import { accessSync, constants, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

function checked(home) {
  if (!isAbsolute(home)) throw new Error('Invalid project location');
  const path = realpathSync(home);
  if (!lstatSync(path).isDirectory()) throw new Error('Expected a directory');
  accessSync(path, constants.W_OK);
  for (const folder of ['projects', '.opendirector']) {
    const child = join(path, folder);
    const info = lstatSync(child, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error('Invalid project directory');
    if (info) accessSync(child, constants.W_OK);
  }
  return path;
}

export function projectLocation(userData) {
  const file = join(userData, 'project-location.json');
  let active, unavailable = false;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved) active = checked(saved);
  } catch (error) {
    unavailable = error.code !== 'ENOENT' || !!lstatSync(file, { throwIfNoEntry: false });
  }
  let next = active;
  const snapshot = () => ({ path: next && join(next, 'projects'), pending: active !== next, unavailable });
  return {
    active,
    snapshot,
    save(home) {
      const value = home === null ? undefined : checked(home);
      writeFileSync(file + '.tmp', JSON.stringify(value ?? null), { mode: 0o600 });
      renameSync(file + '.tmp', file);
      next = value;
      unavailable = false;
      return snapshot();
    },
  };
}
