import { lstat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

async function modified(project, workspace) {
  if (project.updatedAt) {
    const value = Date.parse(project.updatedAt)
    if (Number.isFinite(value)) return value
  }
  if (!workspace || typeof project.path !== 'string') return null
  const folder = resolve(project.path)
  if (dirname(folder) !== resolve(workspace, 'projects')) return null
  try {
    if (!(await lstat(folder)).isDirectory()) return null
    const manifest = await lstat(join(folder, 'project.json'))
    return manifest.isFile() ? manifest.mtimeMs : null
  } catch {
    return null
  }
}

export async function projectLinks(projects, workspace) {
  const rows = await Promise.all(
    projects
      .filter(
        (p) =>
          p &&
          typeof p.name === 'string' &&
          typeof p.id === 'string' &&
          /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(p.id),
      )
      .map(async (p) => ({
        id: p.id,
        name: p.name,
        modified: await modified(p, workspace),
      })),
  )
  return rows.sort((a, b) => (b.modified || 0) - (a.modified || 0))
}
