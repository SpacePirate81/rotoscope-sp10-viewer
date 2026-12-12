/**
 * Sanity check for a Wikipedia booster diff.
 *
 * Auto-publish only when every changed row is a clean fleet update:
 *   - one existing booster gains exactly 1 flight, its last-flight date does
 *     not move backward, and its status stays in the active/planned set
 *     (Active, Active launch assigned, Planned not yet flown)
 *   - or a status flip that stays inside that same set (a launch assignment)
 *   - or at most two new boosters, each with 0 or 1 flight and no conflict flag
 *
 * Anything else is held for Sprucc: a count drop, a removed serial, a flight
 * count that falls or jumps by more than 1, a status that leaves the active
 * set (lost, expended, retired, on display, test article), a description-only
 * rewrite, an unresolved conflict flag on a touched row, an empty required
 * field, or a diff larger than the caps below.
 *
 * A conflict flag that is already on an untouched booster does not block a
 * clean update of a different booster. A flag that clears as part of a +1
 * flight (the B1095 "flown count is still 8" case) is not unresolved.
 */

export const SANITY_LIMITS = {
  /** Added + changed + removed rows. A busy assignment pass fits under this. */
  maxRowChanges: 16,
  /** New serials in one revision. */
  maxAdded: 2,
  /** Existing boosters that may each gain exactly one flight. */
  maxFlightIncrements: 3,
  /** Removals at or above this count are called a mass deletion. */
  massDeletion: 3,
}

export const BENIGN_STATUSES = ['Active', 'Active, launch assigned', 'Planned, not yet flown']

export const KNOWN_STATUSES = [
  ...BENIGN_STATUSES,
  'Expended',
  'On display',
  'Retired',
  'Lost / destroyed',
  'Test article',
]

const BENIGN = new Set(BENIGN_STATUSES)
const KNOWN = new Set(KNOWN_STATUSES)
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const SERIAL = /^B\d{4}$/

function sample(values, limit = 8) {
  if (values.length <= limit) return values.join(', ')
  return `${values.slice(0, limit).join(', ')}, +${values.length - limit} more`
}

function flagText(row) {
  return typeof row?.flag === 'string' ? row.flag.trim() : ''
}

export function validateBoosterList(boosters) {
  if (!Array.isArray(boosters)) return ['malformed manifest: boosters is not a list']
  const reasons = []
  const seen = new Set()
  boosters.forEach((row, index) => {
    const sn = typeof row?.sn === 'string' ? row.sn : ''
    const problems = []
    if (!SERIAL.test(sn)) problems.push('serial')
    else if (seen.has(sn)) problems.push('duplicate serial')
    if (sn) seen.add(sn)
    if (!KNOWN.has(row?.status)) problems.push('status')
    if (typeof row?.description !== 'string' || !row.description.trim()) problems.push('empty description')
    if (!Number.isInteger(row?.flights) || row.flights < 0) problems.push('flights')
    if (typeof row?.vers !== 'string') problems.push('version')
    if (
      typeof row?.first !== 'string' ||
      typeof row?.last !== 'string' ||
      typeof row?.fh !== 'string' ||
      typeof row?.flag !== 'string'
    ) {
      problems.push('text fields')
    }
    if (!Number.isInteger(row?.orderFlown) || row.orderFlown < 1) problems.push('orderFlown')
    if (Number.isInteger(row?.flights) && row.flights > 0) {
      if (!ISO_DATE.test(row?.first ?? '')) problems.push('first flight date')
      if (!ISO_DATE.test(row?.last ?? '')) problems.push('last flight date')
    }
    if (problems.length) {
      reasons.push(`malformed booster ${sn || index}: ${problems.join(', ')}`)
    }
  })
  return reasons
}

function classifyChange(change, nextRow) {
  if (!nextRow) return `malformed booster ${change.sn || '?'}: missing from parsed manifest`
  if (flagText(nextRow)) return `unresolved conflict flag on ${change.sn}`

  if (change.kind === 'added') {
    if (!BENIGN.has(nextRow.status)) {
      return `new booster ${change.sn} has status ${nextRow.status}`
    }
    if (!Number.isInteger(nextRow.flights) || nextRow.flights > 1) {
      return `new booster ${change.sn} appears with ${nextRow.flights} flights`
    }
    return null
  }

  const fields = change.fields ?? {}
  const names = Object.keys(fields)
  if (
    fields.status &&
    !(BENIGN.has(fields.status.from) && BENIGN.has(fields.status.to))
  ) {
    return `status on ${change.sn} changed from ${fields.status.from} to ${fields.status.to}`
  }
  const flight = fields.flights
  if (flight) {
    const from = flight.from
    const to = flight.to
    const singleStep = Number.isInteger(from) && Number.isInteger(to) && to === from + 1
    if (!singleStep) {
      if (Number.isInteger(from) && Number.isInteger(to) && to < from) {
        return `flight count on ${change.sn} dropped from ${from} to ${to}`
      }
      return `flight count on ${change.sn} changed from ${from} to ${to}`
    }
    if (fields.first?.from) return `first-flight date rewritten on ${change.sn}`
    if (fields.last) {
      const nextLast = fields.last.to
      const prevLast = fields.last.from
      if (typeof nextLast !== 'string' || !ISO_DATE.test(nextLast)) {
        return `last-flight date on ${change.sn} is not a date`
      }
      if (typeof prevLast === 'string' && ISO_DATE.test(prevLast) && nextLast < prevLast) {
        return `last-flight date moved backward on ${change.sn}`
      }
    }
    return null
  }

  if (names.length === 1 && names[0] === 'status') return null

  if (fields.flag) return `conflict flag changed on ${change.sn}`
  if (!names.length) return null
  return `suspicious change on ${change.sn}: ${names.join(', ')}`
}

/**
 * @returns {{ publish: boolean, reasons: string[] }}
 * publish is true only when reasons is empty.
 */
export function assessManifestUpdate({ previous, next, changes }) {
  const previousRows = previous ?? []
  const nextRows = next ?? []
  const rowChanges = changes ?? []
  const reasons = []

  const malformed = validateBoosterList(nextRows)
  if (malformed.length >= SANITY_LIMITS.massDeletion) {
    reasons.push(
      `suspicious multi-row wipe: ${malformed.length} boosters failed field checks`,
    )
  }
  reasons.push(...malformed.slice(0, 8))
  if (malformed.length > 8) reasons.push(`and ${malformed.length - 8} more malformed boosters`)

  if (previousRows.length > 0 && nextRows.length < previousRows.length) {
    reasons.push(`booster count dropped from ${previousRows.length} to ${nextRows.length}`)
  }

  const removed = rowChanges.filter((change) => change.kind === 'removed')
  if (removed.length >= SANITY_LIMITS.massDeletion) {
    reasons.push(
      `mass deletion: ${removed.length} boosters removed (${sample(removed.map((change) => change.sn))})`,
    )
  } else if (removed.length > 0) {
    reasons.push(`unexpected row removal: ${sample(removed.map((change) => change.sn))}`)
  }

  if (rowChanges.length > SANITY_LIMITS.maxRowChanges) {
    reasons.push(
      `unusually large diff: ${rowChanges.length} row changes (limit ${SANITY_LIMITS.maxRowChanges})`,
    )
  }

  const added = rowChanges.filter((change) => change.kind === 'added')
  if (added.length > SANITY_LIMITS.maxAdded) {
    reasons.push(
      `unusually large addition: ${added.length} new boosters (limit ${SANITY_LIMITS.maxAdded})`,
    )
  }

  const increments = rowChanges.filter((change) => {
    const flight = change.fields?.flights
    return Number.isInteger(flight?.from) && flight.to === flight.from + 1
  })
  if (increments.length > SANITY_LIMITS.maxFlightIncrements) {
    reasons.push(
      `unusually large launch batch: ${increments.length} flight increments (limit ${SANITY_LIMITS.maxFlightIncrements})`,
    )
  }

  const nextBySn = new Map(nextRows.map((row) => [row.sn, row]))
  const rowProblems = []
  for (const change of rowChanges) {
    if (change.kind === 'removed') continue
    const problem = classifyChange(change, nextBySn.get(change.sn))
    if (problem) rowProblems.push(problem)
  }
  if (rowProblems.length >= SANITY_LIMITS.massDeletion) {
    reasons.push(
      `suspicious multi-row change: ${rowProblems.length} rows are not a clean launch or assignment update`,
    )
  }
  reasons.push(...rowProblems.slice(0, 8))
  if (rowProblems.length > 8) reasons.push(`and ${rowProblems.length - 8} more row problems`)

  return { publish: reasons.length === 0, reasons }
}
