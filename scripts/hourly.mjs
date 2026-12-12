/**
 * Hourly Wikipedia check.
 * Same revision id: exit 0, unless a pending diff was never sanity-checked.
 * New id with no booster-row changes: write state only.
 * Clean launch or assignment update: write the accepted manifest and the log.
 * Suspicious, broken, or unusually large update: write pending JSON and a
 * row diff with holdReason, and leave the accepted file alone.
 *
 *   node scripts/hourly.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataPaths, readJson, writeJson } from './lib/files.mjs'
import {
  fetchLatestRevisionLive,
  fetchParseHtmlLive,
  runHourly,
} from './lib/manifest.mjs'

const here = dirname(fileURLToPath(import.meta.url))

export function defaultDataDir() {
  return process.env.BOOSTER_DATA_DIR
    ? resolve(process.env.BOOSTER_DATA_DIR)
    : resolve(here, '../mission-control-site/data')
}

async function offlineFixture() {
  if (!process.env.BOOSTER_OFFLINE_FIXTURE) return null
  return JSON.parse(await readFile(process.env.BOOSTER_OFFLINE_FIXTURE, 'utf8'))
}

export async function createHourlyIo(dataDir) {
  const paths = dataPaths(dataDir)
  const offline = await offlineFixture()
  return {
    now() {
      return process.env.BOOSTER_NOW || new Date().toISOString().replace('.000Z', 'Z')
    },
    async fetchLatestRevision() {
      if (offline) {
        return {
          id: String(offline.revision.id),
          timestamp: offline.revision.timestamp,
        }
      }
      return fetchLatestRevisionLive()
    },
    async fetchParseHtml(revId) {
      if (offline) return offline.html
      return fetchParseHtmlLive(revId)
    },
    readState: () => readJson(paths.state),
    readAccepted: () => readJson(paths.accepted),
    readPending: () => readJson(paths.pending),
    readDiff: () => readJson(paths.diff),
    writeState: (value) => writeJson(paths.state, value),
    writePending: (value) => writeJson(paths.pending, value),
    writeDiff: (value) => writeJson(paths.diff, value),
    writeAccepted: (value) => writeJson(paths.accepted, value),
    async appendAcceptRecord(record) {
      const log = (await readJson(paths.log)) ?? []
      log.push(record)
      await writeJson(paths.log, log)
    },
  }
}

function isMain() {
  const entry = process.argv[1]
  return Boolean(entry) && fileURLToPath(import.meta.url) === resolve(entry)
}

if (isMain()) {
  const result = await runHourly(await createHourlyIo(defaultDataDir()))
  process.stdout.write(`${JSON.stringify(result)}\n`)
  process.exit(result.exitCode ?? 0)
}
