/**
 * Accept only when the request names the pending diff's toRevId.
 * Without --apply this only checks and writes nothing.
 *
 *   node scripts/accept-request.mjs --request-json '{"toRevId":"1390115682"}'
 *   node scripts/accept-request.mjs --apply
 */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcceptIo, defaultDataDir } from './accept.mjs'
import { dataPaths, readJson } from './lib/files.mjs'
import { runAccept } from './lib/manifest.mjs'

export function revFromRequest(raw) {
  if (raw && typeof raw === 'object') return String(raw.toRevId ?? '').trim()
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  if (!text) return ''
  if (text.startsWith('{')) return revFromRequest(JSON.parse(text))
  return text
}

export async function checkAcceptRequest(dataDir, requestRaw) {
  const pending = await readJson(dataPaths(dataDir).diff)
  const pendingRev = pending?.toRevId ? String(pending.toRevId) : ''
  const requested = revFromRequest(requestRaw)
  if (!pendingRev) return { ok: false, reason: 'refuse accept: pending diff has no toRevId' }
  if (requested !== pendingRev) {
    return {
      ok: false,
      reason: `refuse accept: request toRevId ${requested || '(empty)'} != pending toRevId ${pendingRev}`,
    }
  }
  return { ok: true, toRevId: pendingRev }
}

function argValue(flag) {
  const index = process.argv.indexOf(flag)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const dataDir = defaultDataDir()
  const inline = argValue('--request-json')
  const requestRaw = inline
    ? inline
    : await readFile(resolve(dataDir, 'boosters-accept.request'), 'utf8')
  const result = await checkAcceptRequest(dataDir, requestRaw)
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (!result.ok) process.exit(1)
  if (!process.argv.includes('--apply')) return
  const accepted = await runAccept(createAcceptIo(dataDir))
  process.stdout.write(
    `${JSON.stringify({
      acceptedAt: accepted.record.acceptedAt,
      wikipediaRevId: accepted.record.wikipediaRevId,
      boosters: accepted.record.boosters,
    })}\n`,
  )
}

function isMain() {
  const entry = process.argv[1]
  return Boolean(entry) && fileURLToPath(import.meta.url) === resolve(entry)
}

if (isMain()) await main()
