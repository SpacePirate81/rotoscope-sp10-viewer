/**
 * Falcon 9 first-stage booster manifest.
 * Port of the Dec 7 Wikipedia parse (rev 1389993007): four tables,
 * rowspans resolved, one row per booster, first-flight order.
 * No network and no secrets.
 * The hourly job writes the accepted file only after the sanity check
 * calls the diff a clean launch or assignment update. Anything suspicious
 * is held in the pending files for Sprucc.
 */

import { assessManifestUpdate } from './sanity.mjs'

export const LICENSE = 'CC BY-SA 4.0'
export const SOURCE_URL =
  'https://en.wikipedia.org/wiki/List_of_Falcon_9_first-stage_boosters'
export const SOURCE_TITLE = 'List of Falcon 9 first-stage boosters'
export const MEDIAWIKI_API = 'https://en.wikipedia.org/w/api.php'
export const USER_AGENT =
  'MissionControlBoosterManifest/1.0 (https://github.com/SpacePirate81/rotoscope-sp10-viewer; Falcon 9 booster manifest)'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MONTH_INDEX = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
}
const MONTH_NAME = Object.keys(MONTH_INDEX).join('|')

/**
 * Open conflicts from the Dec 7 cross-check. No winner is picked.
 * Sprucc review (later) is what clears these.
 */
const OPEN_FLAGS = {
  B1086:
    'CONFLICT — OPEN: B1086 classification. Wikipedia: destroyed in a landing failure (JRTI, Mar 3, 2025). SpaceX, via SpaceNews: lost after a successful landing when an aft fire damaged a leg and the booster tipped over. The booster is lost in both.',
  B1091:
    'CONFLICT — OPEN: whether B1091 is active. Wikipedia lists it under presumed active (3 flights, Falcon Heavy core planned, date unknown). Fleet lists of 24 active boosters leave it out. The flight count of 3 agrees.',
  B1095:
    'CONFLICT — OPEN: B1095 flight 9 date. Wikipedia row: Dec 6, 2026 (planned). SpaceX launches page and a fleet list: Dec 7, 2026. The flown count of 8 is not in dispute.',
}

/** B1095's open flag is only about a planned 9th flight while the flown count is still 8. */
export function openFlag(sn, flightCount) {
  if (sn === 'B1095' && flightCount !== 8) return ''
  return OPEN_FLAGS[sn] ?? ''
}

export function pendingNeedsFlagRefresh(pending) {
  if (!pending?.boosters?.length) return false
  return pending.boosters.some((row) => row.flag && openFlag(row.sn, row.flights) !== row.flag)
}

const DIFF_FIELDS = ['vers', 'status', 'description', 'flights', 'first', 'last', 'fh', 'flag']

function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_all, ent) => {
    const token = ent.toLowerCase()
    if (token === 'amp') return '&'
    if (token === 'lt') return '<'
    if (token === 'gt') return '>'
    if (token === 'quot') return '"'
    if (token === 'apos') return "'"
    if (token === 'nbsp') return ' '
    if (token.startsWith('#x')) return String.fromCodePoint(Number.parseInt(token.slice(2), 16))
    return String.fromCodePoint(Number.parseInt(token.slice(1), 10))
  })
}

export function cleanText(value) {
  return decodeEntities(String(value ?? ''))
    .replace(/\u00a0/g, ' ')
    .replace(/[\u2010\u2011\u2012\u2013]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')')
    .trim()
}

function stripNoise(html) {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<link\b[^>]*\/?>/gi, '')
    .replace(/<img\b[^>]*\/?>/gi, '')
}

function cellText(inner) {
  const withBreaks = inner.replace(/<br\s*\/?>/gi, ' ')
  const withoutTags = withBreaks.replace(/<[^>]+>/g, ' ')
  const text = cleanText(withoutTags)
  if (/^[—-]\s*N\/a$/i.test(text) || text === '—' || text === '-' || /^N\/a$/i.test(text)) {
    return '—'
  }
  return text
}

function extractBalanced(html, tagName) {
  const re = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi')
  const blocks = []
  let depth = 0
  let start = -1
  for (const match of html.matchAll(re)) {
    const token = match[0]
    if (token[1] !== '/') {
      if (depth === 0) start = match.index
      depth += 1
    } else {
      depth -= 1
      if (depth === 0 && start >= 0) {
        blocks.push(html.slice(start, match.index + token.length))
        start = -1
      }
      if (depth < 0) depth = 0
    }
  }
  return blocks
}

function elementInner(block) {
  return block.replace(/^<[^>]+>/, '').replace(/<\/[^>]+>\s*$/, '')
}

function tagAttrs(openTag) {
  const rowspan = /rowspan\s*=\s*["']?(\d+)/i.exec(openTag)
  const colspan = /colspan\s*=\s*["']?(\d+)/i.exec(openTag)
  return {
    rowspan: rowspan ? Number(rowspan[1]) : 1,
    colspan: colspan ? Number(colspan[1]) : 1,
  }
}

function extractCells(rowHtml) {
  const inner = elementInner(rowHtml)
  const cells = []
  const re = /<t[dh]\b[^>]*>[\s\S]*?<\/t[dh]>/gi
  for (const match of inner.matchAll(re)) {
    const block = match[0]
    const open = /^<[^>]+>/.exec(block)[0]
    const { rowspan, colspan } = tagAttrs(open)
    cells.push({
      text: cellText(elementInner(block)),
      rowspan,
      colspan,
    })
  }
  return cells
}

function gridFromTable(tableHtml) {
  const rows = extractBalanced(tableHtml, 'tr').map(extractCells)
  const span = new Map()
  const grid = []
  for (const cells of rows) {
    const out = []
    let column = 0
    const pending = cells.slice()
    let guard = 0
    while (pending.length || [...span.keys()].some((key) => key >= column)) {
      guard += 1
      if (guard > 500) {
        throw new Error('rowspan grid did not resolve')
      }
      if (span.has(column) && span.get(column).left > 0) {
        const entry = span.get(column)
        out.push(entry.text)
        entry.left -= 1
        if (entry.left === 0) span.delete(column)
        column += 1
        continue
      }
      if (!pending.length) break
      const cell = pending.shift()
      for (let offset = 0; offset < cell.colspan; offset += 1) {
        out.push(cell.text)
        if (cell.rowspan > 1) {
          span.set(column, { text: cell.text, left: cell.rowspan - 1 })
        }
        column += 1
      }
    }
    grid.push(out)
  }
  return grid
}

function headerIndex(headers, label, pattern) {
  const index = headers.findIndex((header) => pattern.test(header.toLowerCase()))
  if (index < 0) {
    throw new Error(`Booster table is missing a ${label} column (headers: ${headers.join(' | ')})`)
  }
  return index
}

function columnMap(headers) {
  return {
    sn: headerIndex(headers, 'S/N', /^s\/n\b/),
    ver: headerIndex(headers, 'version', /^(version|type)\b/),
    date: headerIndex(headers, 'launch date', /launch date/),
    fno: headerIndex(headers, 'flight number', /flight no/),
    pay: headerIndex(headers, 'payload', /^payload\b/),
    launch: headerIndex(headers, 'launch pad', /^launch \(pad\)/),
    land: headerIndex(headers, 'landing', /^landing\b/),
    fate: headerIndex(headers, 'fate', /^(fate|status)\b/),
    claimed: headers.findIndex((header) => /^launches\b/.test(header.toLowerCase())),
  }
}

function isoOf(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function parseDate(value) {
  const text = cleanText(value)
  if (!text || text === '—' || text === '?') return null
  const full = new RegExp(
    `\\b(${MONTH_NAME})\\s+(\\d{1,2}),\\s*(\\d{4})\\b`,
    'i',
  ).exec(text)
  if (full) {
    return isoOf(Number(full[3]), MONTH_INDEX[full[1].toLowerCase()], Number(full[2]))
  }
  const dmy = new RegExp(`\\b(\\d{1,2})\\s+(${MONTH_NAME})\\s+(\\d{4})\\b`, 'i').exec(text)
  if (dmy) {
    return isoOf(Number(dmy[3]), MONTH_INDEX[dmy[2].toLowerCase()], Number(dmy[1]))
  }
  const range = new RegExp(
    `\\b(${MONTH_NAME})\\b(?:\\s*-\\s*(?:${MONTH_NAME}))?\\s*,?\\s*(\\d{4})\\b`,
    'i',
  ).exec(text)
  if (range) {
    return isoOf(Number(range[2]), MONTH_INDEX[range[1].toLowerCase()], 1)
  }
  const made = /\b(?:manufactured|built|tested)\s+in\s+(\d{4})\b/i.exec(text)
  if (made) return isoOf(Number(made[1]), 1, 1)
  return null
}

function monthDay(iso) {
  const [, month, day] = iso.split('-').map(Number)
  return `${MONTHS[month - 1]} ${day}`
}

function monthYear(iso) {
  const [year, month] = iso.split('-').map(Number)
  return `${MONTHS[month - 1]} ${year}`
}

export function shortPayload(value) {
  const text = cleanText(value)
  if (!text || text === '—' || text === '?') return ''
  const group = /group\s*(\d+)\s*-\s*(\d+)/i.exec(text)
  if (/starlink/i.test(text) && group) return `Starlink ${group[1]}-${group[2]}`
  const outside = text.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()
  const codes = [...text.matchAll(/\(([^)]+)\)/g)]
    .map((match) => match[1].trim())
    .filter((code) => /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/.test(code))
  if (codes.length && outside.length > 18) return codes[codes.length - 1]
  const base = outside || text
  if (base.length > 42) return `${base.slice(0, 40).trim()}…`
  return base
}

function landingSite(land) {
  const match = /\(([^)]+)\)\s*$/.exec(cleanText(land))
  if (!match) return ''
  const site = match[1].trim()
  if (/parachute|ocean|net|failure|no attempt|n\/a|—/i.test(site)) return ''
  return site
}

function joinBits(head, payload, when) {
  return [head, payload, when].filter(Boolean).join(', ')
}

function clip(value, max) {
  const text = cleanText(value)
  if (text.length <= max) return text
  return `${text.slice(0, max - 1).trim()}…`
}

function leadIn(value) {
  const text = cleanText(value)
  if (!text) return ''
  if (/^(?:January|February|March|April|May|June|July|August|September|October|November|December|\d)/i.test(text)) {
    return text
  }
  return text.charAt(0).toLowerCase() + text.slice(1)
}

function lostLine(fate, payload, when, land) {
  const text = cleanText(fate)
  if (!text || text === '—') return 'unknown'
  if (/pad explosion|static fire|before flight/i.test(text)) {
    return joinBits('destroyed before flight', payload, when)
  }
  if (/landing failure|landing attempt aborted/i.test(text)) {
    return joinBits('lost on landing', payload, when)
  }
  if (/parachute/i.test(text) || /parachute/i.test(land)) {
    return joinBits('destroyed, parachute failure', payload, when)
  }
  if (/^sunk\b/i.test(text)) return joinBits('sunk', payload, when)
  if (/during recovery/i.test(text)) return joinBits('destroyed during recovery', payload, when)
  if (/^intentionally destroyed\b/i.test(text)) return clip(leadIn(text), 96)
  if (/^destroyed\b/i.test(text)) return joinBits('destroyed', payload, when)
  return clip(leadIn(text), 96)
}

function onDisplayLine(fate) {
  const text = cleanText(fate)
  const place = /on display\s+at\s+(.+)$/i.exec(text)
  if (place) return `on display at ${place[1].replace(/\.$/, '').trim()}`
  return 'on display'
}

function retiredLine(fate, payload, when) {
  const text = cleanText(fate)
  const extra = text.replace(/^retired\b/i, '').replace(/^[,:\s-]+/, '').trim()
  if (extra && !/^on display\b/i.test(extra)) {
    return clip(`retired, ${leadIn(extra)}`, 96)
  }
  if (payload && when) return `retired after ${payload}, ${when}`
  if (payload) return `retired after ${payload}`
  return 'unknown'
}

function expendedLine(payload, when) {
  if (payload && when) return `expended on ${payload}, ${when}`
  if (payload) return `expended on ${payload}`
  if (when) return `expended, ${when}`
  return 'expended, unknown'
}

function activeLine(flights, payload, iso, site) {
  const count = `${flights} flight${flights === 1 ? '' : 's'}`
  const bits = [`last ${payload || 'unknown'}`]
  if (iso) bits.push(monthDay(iso))
  if (site) bits.push(site)
  return `${count}, ${bits.join(', ')}`
}

function isBlankFate(value) {
  const text = cleanText(value)
  return !text || text === '—' || text === '-' || text === '?'
}

function shortenMonthNames(value) {
  return value.replace(new RegExp(`\\b(${MONTH_NAME})\\b`, 'gi'), (month) => {
    return MONTHS[MONTH_INDEX[month.toLowerCase()] - 1]
  })
}

function testLine(fate, dateText) {
  const date = cleanText(dateText)
  const fateText = cleanText(fate)
  const bits = ['test article']
  if (!isBlankFate(fateText)) {
    if (/destroyed/i.test(fateText)) bits.push('destroyed')
    else if (/never completed/i.test(fateText)) bits.push('never completed')
    else if (/^retired\b/i.test(fateText)) bits.push('retired')
    else if (!/^test article$/i.test(fateText)) bits.push(clip(leadIn(fateText), 60))
  }
  if (date && !isBlankFate(date)) bits.push(shortenMonthNames(leadIn(date)))
  if (bits.length === 1) bits.push('unknown')
  return bits.join(', ')
}

function plannedLine(dateText) {
  const date = cleanText(dateText)
  const iso = parseDate(date)
  if (!date || date === '—' || date === '?' || !iso) {
    return 'planned Falcon Heavy core, date unknown'
  }
  return `planned Falcon Heavy core, ${monthYear(iso)}`
}

function statusFor(record) {
  if (record.test) return 'Test article'
  if (record.activeTable) {
    if (record.sn === 'B1099') return 'Planned, not yet flown'
    if (/^awaiting launch$/i.test(record.fate)) return 'Active, launch assigned'
    return 'Active'
  }
  if (/^expended\b/i.test(record.fate)) return 'Expended'
  if (/^retired\b/i.test(record.fate) && /on display/i.test(record.fate)) return 'On display'
  if (/^retired\b/i.test(record.fate)) return 'Retired'
  if (/^(destroyed|intentionally destroyed|sunk|landing attempt aborted)\b/i.test(record.fate)) {
    return 'Lost / destroyed'
  }
  return `UNMAPPED: ${record.fate}`
}

function describe(record, status) {
  const last = record.flights[record.flights.length - 1] ?? record.planned[0]
  const payload = last ? shortPayload(last.payload) : ''
  const whenIso = last?.iso || parseDate(record.dateText)
  const when = whenIso ? monthYear(whenIso) : ''
  if (status === 'Test article') return testLine(record.fate, record.dateText)
  if (status === 'Planned, not yet flown') return plannedLine(record.dateText)
  if (status === 'Expended') return expendedLine(payload, when)
  if (status === 'On display') return onDisplayLine(record.fate)
  if (status === 'Retired') return retiredLine(record.fate, payload, when)
  if (status === 'Lost / destroyed') return lostLine(record.fate, payload, when, last?.land ?? '')
  return activeLine(record.flights.length, payload, last?.iso ?? '', landingSite(last?.land ?? ''))
}

function versionLabel(flights, fallback) {
  const seen = []
  for (const flight of flights) {
    const version = cleanText(flight.ver)
    if (version && version !== '—' && !seen.includes(version)) seen.push(version)
  }
  if (!seen.length && fallback && fallback !== '—') seen.push(cleanText(fallback))
  return seen.join(' / ')
}

function fhRole(flights, planned) {
  let sides = 0
  let cores = 0
  for (const flight of flights) {
    const version = flight.ver.toLowerCase()
    if (version.includes('side')) sides += 1
    else if (version.includes('core')) cores += 1
  }
  const plannedCore = planned.some((row) =>
    /core|falcon heavy/i.test(`${row.ver} ${row.payload} ${row.launch}`),
  )
  const parts = []
  if (sides) parts.push(sides > 1 ? `Side ×${sides}` : 'Side')
  if (cores) parts.push(cores > 1 ? `Core ×${cores}` : 'Core')
  if (plannedCore && cores === 0) parts.push('Core planned')
  return parts.join(', ')
}

function isBoosterTable(headers) {
  const joined = headers.join(' | ').toLowerCase()
  return joined.includes('s/n') && /fate|status/.test(joined) && /version|type/.test(joined)
}

function readTables(html) {
  const stripped = stripNoise(html)
  const tables = []
  for (const tableHtml of extractBalanced(stripped, 'table')) {
    const grid = gridFromTable(tableHtml)
    if (!grid.length) continue
    const headers = grid[0].map((cell) => cleanText(cell))
    if (!isBoosterTable(headers)) continue
    tables.push({ headers, grid })
    if (tables.length === 4) break
  }
  if (tables.length !== 4) {
    throw new Error(`Expected 4 Falcon 9 booster tables, found ${tables.length}`)
  }
  return tables
}

function blankFlight(row, columns) {
  return {
    ver: row[columns.ver] ?? '',
    dateText: row[columns.date] ?? '',
    iso: parseDate(row[columns.date] ?? ''),
    fno: row[columns.fno] ?? '',
    payload: row[columns.pay] ?? '',
    launch: row[columns.launch] ?? '',
    land: row[columns.land] ?? '',
    fate: row[columns.fate] ?? '',
  }
}

export function parseBoostersFromHtml(html, meta) {
  if (!meta?.wikipediaRevId || !meta?.wikipediaRevAt) {
    throw new Error('wikipediaRevId and wikipediaRevAt are required')
  }
  const tables = readTables(html)
  const grouped = new Map()
  tables.forEach((table, tableIndex) => {
    const columns = columnMap(table.headers)
    const activeTable = /^status\b/i.test(table.headers[columns.fate])
    for (const row of table.grid.slice(1)) {
      const sn = cleanText(row[columns.sn] ?? '')
      if (!/^B\d{4}$/.test(sn)) continue
      if (!grouped.has(sn)) {
        grouped.set(sn, {
          sn,
          tableIndex,
          activeTable,
          columns,
          rows: [],
        })
      }
      grouped.get(sn).rows.push(row)
    }
  })

  const records = []
  for (const group of grouped.values()) {
    const flights = []
    const planned = []
    for (const row of group.rows) {
      const flight = blankFlight(row, group.columns)
      if (/^(?:F9|FH)-\d+$/.test(flight.fno)) flights.push(flight)
      else planned.push(flight)
    }
    const firstRow = group.rows[0]
    const version = cleanText(firstRow[group.columns.ver] ?? '')
    const fate = cleanText(group.rows[group.rows.length - 1][group.columns.fate] ?? '')
    const dateText = cleanText(firstRow[group.columns.date] ?? '')
    const record = {
      sn: group.sn,
      test: /test$/i.test(version),
      activeTable: group.activeTable,
      fate,
      dateText,
      flights,
      planned,
      version,
      claimed:
        group.columns.claimed >= 0 ? cleanText(firstRow[group.columns.claimed] ?? '') : '',
    }
    const status = statusFor(record)
    const firstFlight = flights[0]
    const lastFlight = flights[flights.length - 1]
    const sort = firstFlight?.iso || parseDate(dateText) || '2100-01-01'
    records.push({
      sn: group.sn,
      vers: versionLabel(flights, version),
      status,
      description: describe(record, status),
      flights: flights.length,
      first: firstFlight?.iso || (record.test ? dateText : ''),
      last: lastFlight?.iso || '',
      fh: fhRole(flights, planned),
      flag: openFlag(group.sn, flights.length),
      sort,
      claimed: record.claimed,
    })
  }

  const unmapped = records.filter((row) => row.status.startsWith('UNMAPPED'))
  if (unmapped.length) {
    throw new Error(
      `Unmapped booster status: ${unmapped.map((row) => `${row.sn} (${row.status})`).join('; ')}`,
    )
  }
  if (records.length < 50) {
    throw new Error(`Booster parse returned only ${records.length} rows`)
  }

  records.sort((a, b) => a.sort.localeCompare(b.sort) || a.sn.localeCompare(b.sn))
  const boosters = records.map((row, index) => ({
    orderFlown: index + 1,
    sn: row.sn,
    vers: row.vers,
    status: row.status,
    description: row.description,
    flights: row.flights,
    first: row.first,
    last: row.last,
    fh: row.fh,
    flag: row.flag,
  }))

  return {
    wikipediaRevId: String(meta.wikipediaRevId),
    wikipediaRevAt: meta.wikipediaRevAt,
    acceptedAt: meta.acceptedAt ?? null,
    license: LICENSE,
    sourceUrl: SOURCE_URL,
    boosters,
  }
}

export function diffBoosters(before, after) {
  const previous = new Map((before ?? []).map((row) => [row.sn, row]))
  const next = new Map((after ?? []).map((row) => [row.sn, row]))
  const changes = []
  for (const [sn, row] of next) {
    const prior = previous.get(sn)
    if (!prior) {
      changes.push({ sn, kind: 'added', row })
      continue
    }
    const fields = {}
    for (const field of DIFF_FIELDS) {
      if (prior[field] !== row[field]) {
        fields[field] = { from: prior[field], to: row[field] }
      }
    }
    if (Object.keys(fields).length) changes.push({ sn, kind: 'changed', fields })
  }
  for (const [sn, row] of previous) {
    if (!next.has(sn)) changes.push({ sn, kind: 'removed', row })
  }
  changes.sort((a, b) => a.sn.localeCompare(b.sn))
  return changes
}

export function buildAcceptedManifest(pending, acceptedAt) {
  return {
    wikipediaRevId: String(pending.wikipediaRevId),
    wikipediaRevAt: pending.wikipediaRevAt,
    acceptedAt,
    license: pending.license || LICENSE,
    sourceUrl: pending.sourceUrl || SOURCE_URL,
    boosters: pending.boosters,
  }
}

function pendingForDisk(parsed, holdReason) {
  const pending = { ...parsed, acceptedAt: null }
  delete pending.holdReason
  if (holdReason) pending.holdReason = holdReason
  return pending
}

async function publishCleanUpdate(io, { revision, previous, parsed, changes }) {
  const now = io.now()
  const accepted = buildAcceptedManifest(parsed, now)
  await io.writeAccepted(accepted)
  await io.appendAcceptRecord({
    acceptedAt: now,
    wikipediaRevId: accepted.wikipediaRevId,
    wikipediaRevAt: accepted.wikipediaRevAt,
    boosters: accepted.boosters.length,
    note: 'auto-published: clean launch update',
  })
  await io.writePending(pendingForDisk(parsed))
  await io.writeDiff({
    fromRevId: previous?.wikipediaRevId ?? null,
    toRevId: accepted.wikipediaRevId,
    generatedAt: now,
    changes,
    held: false,
  })
  await io.writeState({
    lastSeenRevId: accepted.wikipediaRevId,
    lastSeenRevAt: parsed.wikipediaRevAt || revision.timestamp,
    updatedAt: now,
    note: 'auto-published clean launch update',
  })
  return {
    exitCode: 0,
    action: 'published',
    wrote: ['accepted', 'log', 'pending', 'diff', 'state'],
    changeCount: changes.length,
  }
}

async function holdForReview(io, { revision, previous, parsed, changes, reasons }) {
  const now = io.now()
  const holdReason = reasons.join('; ')
  const revId = String(parsed?.wikipediaRevId || revision.id)
  const revAt = parsed?.wikipediaRevAt || revision.timestamp
  const pending = parsed
    ? pendingForDisk(parsed, holdReason)
    : {
        wikipediaRevId: revId,
        wikipediaRevAt: revAt,
        acceptedAt: null,
        license: LICENSE,
        sourceUrl: SOURCE_URL,
        boosters: [],
        holdReason,
      }
  await io.writePending(pending)
  await io.writeDiff({
    fromRevId: previous?.wikipediaRevId ?? null,
    toRevId: revId,
    generatedAt: now,
    changes,
    held: true,
    holdReason,
  })
  await io.writeState({
    lastSeenRevId: revId,
    lastSeenRevAt: revAt,
    updatedAt: now,
    note: `held for review: ${holdReason}`,
  })
  return {
    exitCode: 0,
    action: 'pending',
    wrote: ['pending', 'diff', 'state'],
    changeCount: changes.length,
    holdReason,
  }
}

function seenRevision(parsed, diff, revision) {
  return {
    id: String(parsed?.wikipediaRevId || diff?.toRevId || revision.id),
    timestamp: parsed?.wikipediaRevAt || revision.timestamp,
  }
}

/**
 * A pending diff written before the sanity check has no `held` flag.
 * Recheck it once: publish when it is a clean launch, otherwise stamp the
 * hold reason so the next same-revision run leaves it alone.
 * A diff already marked held stays held until Sprucc accepts it or Wikipedia moves.
 */
async function recheckUnstampedPending(io, { accepted, pending, diff, revision }) {
  if (!diff || diff.held === true) return null
  if (!diff.toRevId) return null
  if (String(accepted?.wikipediaRevId || '') === String(diff.toRevId)) return null
  if (!pending?.boosters?.length) return null
  const changes = diffBoosters(accepted?.boosters ?? [], pending.boosters)
  if (changes.length === 0) return null
  const verdict = assessManifestUpdate({
    previous: accepted?.boosters ?? [],
    next: pending.boosters,
    changes,
  })
  const priorRevision = seenRevision(pending, diff, revision)
  if (verdict.publish) {
    return publishCleanUpdate(io, {
      revision: priorRevision,
      previous: accepted,
      parsed: pending,
      changes,
    })
  }
  return holdForReview(io, {
    revision: priorRevision,
    previous: accepted,
    parsed: pending,
    changes,
    reasons: verdict.reasons,
  })
}

export async function runHourly(io) {
  const revision = await io.fetchLatestRevision()
  const revId = String(revision.id)
  const state = await io.readState()
  const accepted = await io.readAccepted()
  const lastSeen = state?.lastSeenRevId || accepted?.wikipediaRevId || null
  if (lastSeen && revId === String(lastSeen)) {
    const pending = io.readPending ? await io.readPending() : null
    const diff = io.readDiff ? await io.readDiff() : null
    if (!pendingNeedsFlagRefresh(pending)) {
      const replay = await recheckUnstampedPending(io, { accepted, pending, diff, revision })
      if (replay) return replay
      return { exitCode: 0, action: 'unchanged', wrote: [] }
    }
  }

  const html = await io.fetchParseHtml(revId)
  let parsed
  try {
    parsed = parseBoostersFromHtml(html, {
      wikipediaRevId: revId,
      wikipediaRevAt: revision.timestamp,
      acceptedAt: null,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'parse failed'
    return holdForReview(io, {
      revision,
      previous: accepted,
      parsed: null,
      changes: [],
      reasons: [`broken parse: ${message}`],
    })
  }

  const changes = diffBoosters(accepted?.boosters ?? [], parsed.boosters)
  const now = io.now()
  if (changes.length === 0) {
    await io.writeState({
      lastSeenRevId: revId,
      lastSeenRevAt: revision.timestamp,
      updatedAt: now,
      note: 'revision changed, booster rows unchanged',
    })
    return { exitCode: 0, action: 'rev-only', wrote: ['state'] }
  }

  const verdict = assessManifestUpdate({
    previous: accepted?.boosters ?? [],
    next: parsed.boosters,
    changes,
  })
  if (!verdict.publish) {
    return holdForReview(io, {
      revision,
      previous: accepted,
      parsed,
      changes,
      reasons: verdict.reasons,
    })
  }
  return publishCleanUpdate(io, { revision, previous: accepted, parsed, changes })
}

export async function runAccept(io) {
  const pending = await io.readPending()
  if (!pending?.boosters?.length) {
    throw new Error('No pending booster manifest to accept')
  }
  const acceptedAt = io.now()
  const accepted = buildAcceptedManifest(pending, acceptedAt)
  await io.writeAccepted(accepted)
  const record = {
    acceptedAt,
    wikipediaRevId: accepted.wikipediaRevId,
    wikipediaRevAt: accepted.wikipediaRevAt,
    boosters: accepted.boosters.length,
  }
  await io.appendAcceptRecord(record)
  if (io.writePending) await io.writePending(pendingForDisk(pending))
  if (io.readDiff && io.writeDiff) {
    const diff = await io.readDiff()
    if (diff) {
      const next = { ...diff, held: false }
      delete next.holdReason
      await io.writeDiff(next)
    }
  }
  if (io.readState && io.writeState) {
    const state = (await io.readState()) ?? {}
    await io.writeState({
      ...state,
      updatedAt: acceptedAt,
      note: `accepted revision ${accepted.wikipediaRevId}`,
    })
  }
  return { accepted, record }
}

export async function fetchLatestRevisionLive() {
  const url = new URL(MEDIAWIKI_API)
  url.searchParams.set('action', 'query')
  url.searchParams.set('prop', 'revisions')
  url.searchParams.set('titles', SOURCE_TITLE)
  url.searchParams.set('rvprop', 'ids|timestamp')
  url.searchParams.set('format', 'json')
  url.searchParams.set('formatversion', '2')
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
  })
  if (!response.ok) {
    throw new Error(`MediaWiki revision query failed: HTTP ${response.status}`)
  }
  const body = await response.json()
  const page = body?.query?.pages?.[0]
  const revision = page?.revisions?.[0]
  if (!revision?.revid) throw new Error('MediaWiki revision query returned no revision')
  return {
    id: String(revision.revid),
    timestamp: new Date(revision.timestamp).toISOString().replace('.000Z', 'Z'),
  }
}

export async function fetchParseHtmlLive(revId) {
  const url = new URL(MEDIAWIKI_API)
  url.searchParams.set('action', 'parse')
  url.searchParams.set('oldid', String(revId))
  url.searchParams.set('prop', 'text')
  url.searchParams.set('format', 'json')
  url.searchParams.set('formatversion', '2')
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`MediaWiki parse failed: HTTP ${response.status}`)
  const body = await response.json()
  const html = typeof body?.parse?.text === 'string' ? body.parse.text : body?.parse?.text?.['*']
  if (typeof html !== 'string' || html.length < 1000) {
    throw new Error('MediaWiki parse returned no page text')
  }
  return html
}

export function dataCommitNeeded(result) {
  return Array.isArray(result?.wrote) && result.wrote.length > 0
}
