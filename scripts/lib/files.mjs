import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export function dataPaths(dir) {
  return {
    accepted: join(dir, 'boosters-accepted.json'),
    pending: join(dir, 'boosters-pending.json'),
    diff: join(dir, 'boosters-pending.diff.json'),
    state: join(dir, 'boosters-state.json'),
    log: join(dir, 'boosters-accept-log.json'),
  }
}

export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

export async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}
