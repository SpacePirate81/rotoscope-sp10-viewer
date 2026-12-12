/**
 * Accept gate: copy pending JSON onto the accepted file and stamp acceptedAt.
 * Hourly auto-publish uses the same manifest shape. This script is the manual gate.
 * The page reads only the accepted file.
 *
 *   node scripts/accept.mjs
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataPaths, readJson, writeJson } from './lib/files.mjs'
import { runAccept } from './lib/manifest.mjs'

const here = dirname(fileURLToPath(import.meta.url))

export function defaultDataDir() {
  return process.env.BOOSTER_DATA_DIR
    ? resolve(process.env.BOOSTER_DATA_DIR)
    : resolve(here, '../mission-control-site/data')
}

export function createAcceptIo(dataDir) {
  const paths = dataPaths(dataDir)
  return {
    now() {
      return process.env.BOOSTER_NOW || new Date().toISOString().replace('.000Z', 'Z')
    },
    readPending: () => readJson(paths.pending),
    writePending: (value) => writeJson(paths.pending, value),
    readDiff: () => readJson(paths.diff),
    writeDiff: (value) => writeJson(paths.diff, value),
    readState: () => readJson(paths.state),
    writeState: (value) => writeJson(paths.state, value),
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
  const result = await runAccept(createAcceptIo(defaultDataDir()))
  process.stdout.write(
    `${JSON.stringify({
      acceptedAt: result.record.acceptedAt,
      wikipediaRevId: result.record.wikipediaRevId,
      boosters: result.record.boosters,
    })}\n`,
  )
}
