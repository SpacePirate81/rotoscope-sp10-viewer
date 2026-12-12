import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createAcceptIo } from './accept.mjs'
import { checkAcceptRequest } from './accept-request.mjs'
import { acceptCommand, decideAccept, newestOwnerComment } from './hullscale-accept.mjs'
import { writeJson, readJson } from './lib/files.mjs'
import { diffBoosters, parseBoostersFromHtml, runAccept, runHourly } from './lib/manifest.mjs'
import { SANITY_LIMITS, assessManifestUpdate } from './lib/sanity.mjs'

const execFileAsync = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ACCEPTED_KEYS = ['acceptedAt', 'boosters', 'license', 'sourceUrl', 'wikipediaRevAt', 'wikipediaRevId']
const ROW_KEYS = ['description', 'fh', 'first', 'flag', 'flights', 'last', 'orderFlown', 'sn', 'status', 'vers']

function booster(sn, overrides = {}) {
  const index = Number(sn.slice(1)) - 1200
  return {
    orderFlown: index + 1,
    sn,
    vers: 'F9 B5',
    status: 'Active',
    description: '2 flights, last Starlink 1-1, Jan 1',
    flights: 2,
    first: '2020-01-07',
    last: '2024-06-01',
    fh: '',
    flag: '',
    ...overrides,
  }
}

function fleet(count, start = 1200) {
  return Array.from({ length: count }, (_, offset) => booster(`B${start + offset}`))
}

function manifest(revId, boosters, extra = {}) {
  return {
    wikipediaRevId: revId,
    wikipediaRevAt: '2026-12-01T00:00:00Z',
    acceptedAt: '2026-12-01T00:00:00Z',
    license: 'CC BY-SA 4.0',
    sourceUrl: 'https://en.wikipedia.org/wiki/List_of_Falcon_9_first-stage_boosters',
    boosters,
    ...extra,
  }
}

function assess(before, after) {
  return assessManifestUpdate({
    previous: before,
    next: after,
    changes: diffBoosters(before, after),
  })
}

function withLaunch(rows, sn, overrides = {}) {
  const next = structuredClone(rows)
  const row = next.find((item) => item.sn === sn)
  row.flights += 1
  row.last = '2026-12-11'
  row.description = `${row.flights} flights, last Starlink 6-90, Dec 11`
  Object.assign(row, overrides)
  return next
}

function memoryIo({ html, revision, accepted, state = null, pending = null, diff = null }) {
  const disk = { accepted, state, pending, diff, log: [], acceptedWrites: 0, parsed: 0 }
  const io = {
    now: () => '2026-12-12T16:00:00Z',
    async fetchLatestRevision() {
      return revision
    },
    async fetchParseHtml() {
      disk.parsed += 1
      if (typeof html === 'function') return html()
      if (html == null) throw new Error('fetchParseHtml should not be called')
      return html
    },
    readState: async () => disk.state,
    readAccepted: async () => disk.accepted,
    readPending: async () => disk.pending,
    readDiff: async () => disk.diff,
    writeState: async (value) => {
      disk.state = value
    },
    writePending: async (value) => {
      disk.pending = value
    },
    writeDiff: async (value) => {
      disk.diff = value
    },
    writeAccepted: async (value) => {
      disk.acceptedWrites += 1
      disk.accepted = value
    },
    appendAcceptRecord: async (record) => {
      disk.log.push(record)
    },
  }
  return { disk, io }
}

function assertAcceptedSchema(accepted) {
  assert.deepEqual(Object.keys(accepted).sort(), ACCEPTED_KEYS)
  assert.equal(Object.hasOwn(accepted, 'holdReason'), false)
  assert.ok(accepted.boosters.length > 0)
  for (const row of accepted.boosters) {
    assert.deepEqual(Object.keys(row).sort(), ROW_KEYS)
  }
}

const HEADS = {
  fate: '<tr><th>S/N</th><th>Version</th><th>Launch date</th><th>Flight No.</th><th>Payload</th><th>Launch (pad)</th><th>Landing</th><th>Fate</th></tr>',
  status:
    '<tr><th>S/N</th><th>Version</th><th>Launch date</th><th>Flight No.</th><th>Payload</th><th>Launch (pad)</th><th>Landing</th><th>Status</th></tr>',
}

function htmlRow({ sn, date, fno, payload, fate }) {
  return `<tr><td>${sn}</td><td>F9 B5</td><td>${date}</td><td>${fno}</td><td>${payload}</td><td>LC-39A</td><td>Success (LZ-4)</td><td>${fate}</td></tr>`
}

function buildHtml({ drop = [], extraFlights = {} } = {}) {
  const dropped = new Set(drop)
  const buckets = [
    { kind: 'fate', fate: 'Expended', start: 1200, end: 1219 },
    { kind: 'fate', fate: 'Retired', start: 1220, end: 1239 },
    { kind: 'fate', fate: 'Destroyed', start: 1240, end: 1259 },
    { kind: 'status', fate: 'Active', start: 1260, end: 1279 },
  ]
  const tables = buckets.map((bucket) => {
    const rows = []
    for (let number = bucket.start; number <= bucket.end; number += 1) {
      const sn = `B${number}`
      if (dropped.has(sn)) continue
      rows.push(
        htmlRow({
          sn,
          date: 'March 14, 2024',
          fno: 'F9-1',
          payload: 'Starlink Group 6-1',
          fate: bucket.fate,
        }),
      )
      for (const extra of extraFlights[sn] ?? []) {
        rows.push(htmlRow({ sn, fate: bucket.fate, ...extra }))
      }
    }
    const head = bucket.kind === 'status' ? HEADS.status : HEADS.fate
    return `<table>${head}${rows.join('')}</table>`
  })
  return `<div>${tables.join('')}</div>`
}

test('a clean single-flight increment auto-publishes', () => {
  const before = fleet(6)
  const after = withLaunch(before, 'B1201')
  const verdict = assess(before, after)
  assert.equal(verdict.publish, true, verdict.reasons.join('; '))
  assert.deepEqual(verdict.reasons, [])
})

test('a launch plus active-status assignments auto-publishes', () => {
  const before = fleet(8)
  const after = withLaunch(before, 'B1203')
  for (const sn of ['B1200', 'B1201', 'B1204', 'B1205']) {
    after.find((row) => row.sn === sn).status = 'Active, launch assigned'
  }
  const verdict = assess(before, after)
  assert.equal(verdict.publish, true, verdict.reasons.join('; '))
})

test('an open conflict on an untouched booster does not block a clean launch', () => {
  const before = fleet(4)
  before[0].flag = 'CONFLICT — OPEN: left alone'
  const after = withLaunch(before, 'B1202')
  const verdict = assess(before, after)
  assert.equal(verdict.publish, true, verdict.reasons.join('; '))
})

test('a conflict flag that clears on a +1 flight still auto-publishes', () => {
  const before = fleet(3)
  before[1].flights = 8
  before[1].flag = 'CONFLICT — OPEN: planned ninth flight'
  const after = withLaunch(before, 'B1201', { flag: '' })
  const verdict = assess(before, after)
  assert.equal(verdict.publish, true, verdict.reasons.join('; '))
})

test('a mass deletion and a one-row drop are held', () => {
  const before = fleet(20)
  const mass = assess(before, structuredClone(before).slice(0, 5))
  assert.equal(mass.publish, false)
  const massText = mass.reasons.join('; ')
  assert.match(massText, /mass deletion: 15 boosters removed/)
  assert.match(massText, /booster count dropped from 20 to 5/)

  const dropped = assess(before, structuredClone(before).slice(0, -1))
  assert.equal(dropped.publish, false)
  const dropText = dropped.reasons.join('; ')
  assert.match(dropText, /booster count dropped from 20 to 19/)
  assert.match(dropText, /unexpected row removal: B1219/)
  assert.doesNotMatch(dropText, /mass deletion/)
})

test('flight drops, fleet-exit status, empty fields, and oversized diffs are held', () => {
  const before = fleet(4)
  const droppedFlights = structuredClone(before)
  droppedFlights[2].flights = 0
  droppedFlights[2].last = ''
  const flightText = assess(before, droppedFlights).reasons.join('; ')
  assert.match(flightText, /flight count on B1202 dropped from 2 to 0/)

  const lost = structuredClone(before)
  lost[1].status = 'Lost / destroyed'
  lost[1].description = 'lost on landing, Starlink 1-1, Dec 2026'
  const lostText = assess(before, lost).reasons.join('; ')
  assert.match(lostText, /status on B1201 changed from Active to Lost \/ destroyed/)

  const blank = structuredClone(before)
  blank[0].description = '  '
  const blankText = assess(before, blank).reasons.join('; ')
  assert.match(blankText, /malformed booster B1200: empty description/)

  const flagged = withLaunch(before, 'B1201', { flag: 'CONFLICT — OPEN: still open' })
  const flagText = assess(before, flagged).reasons.join('; ')
  assert.match(flagText, /unresolved conflict flag on B1201/)

  const wording = structuredClone(before)
  wording[3].description = 'rewritten by a drive-by edit'
  const wordingText = assess(before, wording).reasons.join('; ')
  assert.match(wordingText, /suspicious change on B1203: description/)

  const jump = structuredClone(before)
  jump[0].flights = 4
  jump[0].last = '2026-12-11'
  jump[0].description = '4 flights, last Starlink 6-90, Dec 11'
  const jumpText = assess(before, jump).reasons.join('; ')
  assert.match(jumpText, /flight count on B1200 changed from 2 to 4/)

  const wide = fleet(SANITY_LIMITS.maxRowChanges + 1)
  const assigned = structuredClone(wide)
  for (const row of assigned) row.status = 'Active, launch assigned'
  const wideText = assess(wide, assigned).reasons.join('; ')
  assert.match(wideText, /unusually large diff: 17 row changes \(limit 16\)/)
  assert.equal(assess(wide, assigned).publish, false)
})

test('hourly publishes one new flight parsed from Wikipedia HTML', async () => {
  const baselineHtml = buildHtml()
  const baseline = parseBoostersFromHtml(baselineHtml, {
    wikipediaRevId: '100',
    wikipediaRevAt: '2026-12-01T00:00:00Z',
  })
  baseline.acceptedAt = '2026-12-01T00:00:00Z'
  const launched = buildHtml({
    extraFlights: {
      B1270: [{ date: 'December 11, 2026', fno: 'F9-2', payload: 'Starlink Group 6-90' }],
    },
  })
  const { disk, io } = memoryIo({
    html: launched,
    revision: { id: '101', timestamp: '2026-12-11T18:00:00Z' },
    accepted: baseline,
    state: { lastSeenRevId: '100' },
  })
  const result = await runHourly(io)
  assert.equal(result.action, 'published')
  assert.equal(result.changeCount, 1)
  assert.equal(disk.acceptedWrites, 1)
  assert.equal(disk.log.length, 1)
  assert.equal(disk.log[0].note, 'auto-published: clean launch update')
  assert.equal(disk.log[0].wikipediaRevId, '101')
  assertAcceptedSchema(disk.accepted)
  assert.equal(disk.accepted.acceptedAt, '2026-12-12T16:00:00Z')
  const flown = disk.accepted.boosters.find((row) => row.sn === 'B1270')
  assert.equal(flown.flights, 2)
  assert.equal(flown.last, '2026-12-11')
  assert.equal(flown.status, 'Active')
  assert.equal(disk.diff.held, false)
  assert.equal(disk.diff.toRevId, '101')
  assert.equal(disk.pending.holdReason, undefined)
  assert.equal(disk.state.note, 'auto-published clean launch update')
})

test('hourly holds a mass deletion, a broken parse, and a one-row drop', async () => {
  const baselineHtml = buildHtml()
  const baseline = parseBoostersFromHtml(baselineHtml, {
    wikipediaRevId: '100',
    wikipediaRevAt: '2026-12-01T00:00:00Z',
  })
  baseline.acceptedAt = '2026-12-01T00:00:00Z'
  const removed = Array.from({ length: 15 }, (_, index) => `B${1260 + index}`)

  const mass = memoryIo({
    html: buildHtml({ drop: removed }),
    revision: { id: '201', timestamp: '2026-12-11T18:00:00Z' },
    accepted: structuredClone(baseline),
    state: { lastSeenRevId: '100' },
  })
  const massResult = await runHourly(mass.io)
  assert.equal(massResult.action, 'pending')
  assert.match(massResult.holdReason, /mass deletion: 15 boosters removed/)
  assert.match(massResult.holdReason, /booster count dropped from 80 to 65/)
  assert.equal(mass.disk.acceptedWrites, 0)
  assert.equal(mass.disk.accepted.wikipediaRevId, '100')
  assert.equal(mass.disk.diff.held, true)
  assert.equal(mass.disk.diff.holdReason, massResult.holdReason)
  assert.equal(mass.disk.pending.holdReason, massResult.holdReason)
  assert.equal(mass.disk.pending.boosters.length, 65)

  const broken = memoryIo({
    html: '<p>this page no longer has the booster tables</p>',
    revision: { id: '202', timestamp: '2026-12-11T19:00:00Z' },
    accepted: structuredClone(baseline),
    state: { lastSeenRevId: '100' },
  })
  const brokenResult = await runHourly(broken.io)
  assert.equal(brokenResult.action, 'pending')
  assert.match(brokenResult.holdReason, /broken parse: Expected 4 Falcon 9 booster tables, found 0/)
  assert.equal(broken.disk.acceptedWrites, 0)
  assert.equal(broken.disk.accepted.wikipediaRevId, '100')
  assert.deepEqual(broken.disk.pending.boosters, [])
  assert.equal(broken.disk.diff.held, true)
  assert.equal(broken.disk.diff.changes.length, 0)

  const drop = memoryIo({
    html: buildHtml({ drop: ['B1279'] }),
    revision: { id: '203', timestamp: '2026-12-11T20:00:00Z' },
    accepted: structuredClone(baseline),
    state: { lastSeenRevId: '100' },
  })
  const dropResult = await runHourly(drop.io)
  assert.equal(dropResult.action, 'pending')
  assert.match(dropResult.holdReason, /booster count dropped from 80 to 79/)
  assert.match(dropResult.holdReason, /unexpected row removal: B1279/)
  assert.doesNotMatch(dropResult.holdReason, /mass deletion/)
  assert.equal(drop.disk.acceptedWrites, 0)
  assert.equal(drop.disk.pending.boosters.length, 79)
  assert.equal(drop.disk.diff.held, true)
})

test('hourly CLI auto-publishes a clean launch into the accepted file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'booster-publish-'))
  try {
    const baselineHtml = buildHtml()
    const baseline = parseBoostersFromHtml(baselineHtml, {
      wikipediaRevId: '100',
      wikipediaRevAt: '2026-12-01T00:00:00Z',
    })
    baseline.acceptedAt = '2026-12-01T00:00:00Z'
    await writeJson(join(dir, 'boosters-accepted.json'), baseline)
    await writeJson(join(dir, 'boosters-state.json'), { lastSeenRevId: '100' })
    const fixture = join(dir, 'fixture.json')
    await writeFile(
      fixture,
      JSON.stringify({
        revision: { id: '101', timestamp: '2026-12-11T18:00:00Z' },
        html: buildHtml({
          extraFlights: {
            B1270: [{ date: 'December 11, 2026', fno: 'F9-2', payload: 'Starlink Group 6-90' }],
          },
        }),
      }),
    )
    const { stdout } = await execFileAsync(process.execPath, ['scripts/hourly.mjs'], {
      cwd: root,
      env: {
        ...process.env,
        BOOSTER_DATA_DIR: dir,
        BOOSTER_OFFLINE_FIXTURE: fixture,
        BOOSTER_NOW: '2026-12-12T16:00:00Z',
      },
    })
    const result = JSON.parse(stdout)
    assert.equal(result.action, 'published')
    const accepted = await readJson(join(dir, 'boosters-accepted.json'))
    assertAcceptedSchema(accepted)
    assert.equal(accepted.wikipediaRevId, '101')
    assert.equal(accepted.boosters.find((row) => row.sn === 'B1270').flights, 2)
    const diff = await readJson(join(dir, 'boosters-pending.diff.json'))
    assert.equal(diff.held, false)
    const log = await readJson(join(dir, 'boosters-accept-log.json'))
    assert.equal(log.at(-1).note, 'auto-published: clean launch update')
    assert.equal(log.at(-1).boosters, 80)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a same-revision legacy pending diff publishes when it is clean, and a held diff stays held', async () => {
  const before = fleet(4)
  const after = withLaunch(before, 'B1201')
  const clean = memoryIo({
    html: null,
    revision: { id: '50', timestamp: '2026-12-11T18:00:00Z' },
    accepted: manifest('40', before),
    pending: manifest('50', after, { acceptedAt: null }),
    diff: { fromRevId: '40', toRevId: '50', changes: diffBoosters(before, after) },
    state: { lastSeenRevId: '50' },
  })
  const published = await runHourly(clean.io)
  assert.equal(published.action, 'published')
  assert.equal(clean.disk.parsed, 0)
  assert.equal(clean.disk.accepted.wikipediaRevId, '50')
  assert.equal(clean.disk.accepted.boosters.find((row) => row.sn === 'B1201').flights, 3)

  const held = memoryIo({
    html: null,
    revision: { id: '50', timestamp: '2026-12-11T18:00:00Z' },
    accepted: manifest('40', before),
    pending: manifest('50', after, { acceptedAt: null, holdReason: 'mass deletion: kept' }),
    diff: {
      fromRevId: '40',
      toRevId: '50',
      held: true,
      holdReason: 'mass deletion: kept',
      changes: diffBoosters(before, after),
    },
    state: { lastSeenRevId: '50' },
  })
  const skipped = await runHourly(held.io)
  assert.equal(skipped.action, 'unchanged')
  assert.equal(held.disk.parsed, 0)
  assert.equal(held.disk.acceptedWrites, 0)
  assert.equal(held.disk.accepted.wikipediaRevId, '40')
})

test('HullScale issue #18 ACCEPT promotes a held diff without copying the hold marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'booster-accept-'))
  try {
    const acceptedBoosters = fleet(3)
    const pendingBoosters = withLaunch(acceptedBoosters, 'B1200')
    pendingBoosters.pop()
    const pending = manifest('77', pendingBoosters, {
      acceptedAt: null,
      holdReason: 'booster count dropped from 3 to 2; unexpected row removal: B1202',
    })
    await writeJson(join(dir, 'boosters-accepted.json'), manifest('70', acceptedBoosters))
    await writeJson(join(dir, 'boosters-pending.json'), pending)
    await writeJson(join(dir, 'boosters-pending.diff.json'), {
      fromRevId: '70',
      toRevId: '77',
      generatedAt: '2026-12-11T00:00:00Z',
      changes: [{ sn: 'B1202', kind: 'removed' }],
      held: true,
      holdReason: pending.holdReason,
    })
    await writeJson(join(dir, 'boosters-accept-log.json'), [])
    await writeJson(join(dir, 'boosters-state.json'), {
      lastSeenRevId: '77',
      note: `held for review: ${pending.holdReason}`,
    })

    const ignored = newestOwnerComment([
      { user: { login: 'SpacePirate81' }, created_at: '2026-12-10T00:00:00Z', body: 'looks wrong' },
      { user: { login: 'someone-else' }, created_at: '2026-12-12T00:00:00Z', body: acceptCommand('77') },
      {
        user: { login: 'SpacePirate81' },
        created_at: '2026-12-11T00:00:00Z',
        body: acceptCommand('77'),
      },
    ])
    assert.equal(ignored.body, acceptCommand('77'))
    const decision = decideAccept({
      pendingRev: '77',
      acceptedRev: '70',
      commentBody: ignored.body,
    })
    assert.equal(decision.action, 'accept')
    assert.equal(decision.toRevId, '77')
    assert.equal(
      decideAccept({ pendingRev: '77', acceptedRev: '70', commentBody: 'ship it' }).action,
      'skip',
    )

    const promoted = await runAccept(createAcceptIo(dir))
    assert.equal(promoted.record.wikipediaRevId, '77')
    assert.equal(promoted.record.boosters, 2)
    assert.equal(promoted.record.note, undefined)
    const accepted = await readJson(join(dir, 'boosters-accepted.json'))
    assertAcceptedSchema(accepted)
    assert.equal(accepted.wikipediaRevId, '77')
    assert.equal(accepted.boosters.find((row) => row.sn === 'B1200').flights, 3)
    assert.equal(accepted.boosters.some((row) => row.sn === 'B1202'), false)
    const stillPending = await readJson(join(dir, 'boosters-pending.json'))
    assert.equal(stillPending.holdReason, undefined)
    const diff = await readJson(join(dir, 'boosters-pending.diff.json'))
    assert.equal(diff.held, false)
    assert.equal(diff.holdReason, undefined)
    assert.equal(diff.toRevId, '77')
    const state = await readJson(join(dir, 'boosters-state.json'))
    assert.equal(state.note, 'accepted revision 77')

    const again = decideAccept({
      pendingRev: diff.toRevId,
      acceptedRev: accepted.wikipediaRevId,
      commentBody: acceptCommand('77'),
    })
    assert.equal(again.action, 'skip')
    assert.equal(again.reason, 'already accepted')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the accept-request file promotes a held diff and refuses a mismatched rev', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'booster-request-'))
  try {
    const acceptedBoosters = fleet(2)
    const pendingBoosters = withLaunch(acceptedBoosters, 'B1201')
    await writeJson(join(dir, 'boosters-accepted.json'), manifest('70', acceptedBoosters))
    await writeJson(
      join(dir, 'boosters-pending.json'),
      manifest('88', pendingBoosters, {
        acceptedAt: null,
        holdReason: 'suspicious change on B1201: description',
      }),
    )
    await writeJson(join(dir, 'boosters-pending.diff.json'), {
      fromRevId: '70',
      toRevId: '88',
      held: true,
      holdReason: 'suspicious change on B1201: description',
      changes: [],
    })
    await writeJson(join(dir, 'boosters-accept-log.json'), [])
    await writeJson(join(dir, 'boosters-state.json'), { lastSeenRevId: '88' })

    const refused = await checkAcceptRequest(dir, { toRevId: '1' })
    assert.equal(refused.ok, false)
    assert.match(refused.reason, /refuse accept/)
    assert.equal((await readJson(join(dir, 'boosters-accepted.json'))).wikipediaRevId, '70')

    const ready = await checkAcceptRequest(dir, '{"toRevId":"88"}')
    assert.equal(ready.ok, true)
    assert.equal(ready.applied, true)
    await runAccept(createAcceptIo(dir))
    const accepted = await readJson(join(dir, 'boosters-accepted.json'))
    assertAcceptedSchema(accepted)
    assert.equal(accepted.wikipediaRevId, '88')
    assert.equal(accepted.boosters.find((row) => row.sn === 'B1201').flights, 3)
    const repeat = await checkAcceptRequest(dir, { toRevId: '88' })
    assert.equal(repeat.ok, true)
    assert.equal(repeat.applied, false)
    assert.equal(repeat.reason, 'already accepted')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the workflow keeps dispatch, the HullScale request file, and the external trigger', async () => {
  const workflow = await readFile(resolve(root, '.github/workflows/booster-manifest.yml'), 'utf8')
  assert.match(workflow, /workflow_dispatch/)
  assert.match(workflow, /- hourly\n\s+- accept/)
  assert.match(workflow, /mission-control-site\/data\/boosters-accept\.request/)
  assert.match(workflow, /mission-control-site\/data\/boosters-check\.trigger/)
  assert.match(workflow, /"published"/)
  const pages = await readFile(resolve(root, '.github/workflows/pages.yml'), 'utf8')
  assert.match(pages, /boosters-check\.trigger/)
  assert.match(pages, /upload-pages-artifact/)
  assert.match(pages, /deploy-pages/)
})
