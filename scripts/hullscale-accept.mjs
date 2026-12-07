/**
 * Accept signal from the public HullScale issue titled "booster-accept".
 * Uses GITHUB_TOKEN when the workflow provides it. A read failure is a skip.
 * The newest comment by SpacePirate81 must be exactly:
 *   ACCEPT toRevId=<pending toRevId>
 * Other authors are ignored. An already-accepted revision is left alone.
 *
 *   node scripts/hullscale-accept.mjs
 *   node scripts/hullscale-accept.mjs --apply
 */
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { createAcceptIo, defaultDataDir } from './accept.mjs'
import { dataPaths, readJson } from './lib/files.mjs'
import { runAccept } from './lib/manifest.mjs'

const ISSUE_OWNER = 'SpacePirate81'
const ISSUE_REPO = 'HullScale'
const ISSUE_TITLE = 'booster-accept'
const ACCEPT_AUTHOR = 'SpacePirate81'

export function acceptCommand(revId) {
  return `ACCEPT toRevId=${revId}`
}

export function newestOwnerComment(comments) {
  const mine = (comments || []).filter((comment) => comment?.user?.login === ACCEPT_AUTHOR)
  mine.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
  return mine.at(-1) ?? null
}

export function decideAccept({ pendingRev, acceptedRev, commentBody }) {
  const pending = pendingRev ? String(pendingRev) : ''
  const body = String(commentBody ?? '').trim()
  if (!pending) return { action: 'skip', reason: 'no pending toRevId' }
  const expected = acceptCommand(pending)
  if (body !== expected) {
    return { action: 'skip', reason: body ? `newest SpacePirate81 comment is not ${expected}` : 'no SpacePirate81 accept comment' }
  }
  if (String(acceptedRev || '') === pending) {
    return { action: 'skip', reason: 'already accepted', toRevId: pending }
  }
  return { action: 'accept', toRevId: pending }
}

function apiHeaders() {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'rotoscope-booster-accept',
    'x-github-api-version': '2022-11-28',
  }
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  return headers
}

async function publicJson(url) {
  const response = await fetch(url, { headers: apiHeaders() })
  if (!response.ok) {
    const error = new Error(`HullScale read failed: HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  return response.json()
}

export async function readHullScaleSignal() {
  const listed = await publicJson(
    `https://api.github.com/repos/${ISSUE_OWNER}/${ISSUE_REPO}/issues?state=open&per_page=100`,
  )
  const issue = (Array.isArray(listed) ? listed : []).find(
    (item) => item.title === ISSUE_TITLE && !item.pull_request,
  )
  if (!issue) return { issue: null, comment: null }
  const comments = []
  for (let page = 1; page <= 5; page += 1) {
    const batch = await publicJson(
      `https://api.github.com/repos/${ISSUE_OWNER}/${ISSUE_REPO}/issues/${issue.number}/comments?per_page=100&page=${page}`,
    )
    if (!Array.isArray(batch) || batch.length === 0) break
    comments.push(...batch)
    if (batch.length < 100) break
  }
  return { issue, comment: newestOwnerComment(comments) }
}

async function main() {
  const dataDir = defaultDataDir()
  const paths = dataPaths(dataDir)
  const pending = await readJson(paths.diff)
  const accepted = await readJson(paths.accepted)
  let signal
  try {
    signal = await readHullScaleSignal()
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({
        action: 'skip',
        reason: error instanceof Error ? error.message : 'HullScale read failed',
        issue: null,
        issueUrl: null,
      })}\n`,
    )
    return
  }
  const decision = decideAccept({
    pendingRev: pending?.toRevId,
    acceptedRev: accepted?.wikipediaRevId,
    commentBody: signal.comment?.body,
  })
  const result = {
    ...decision,
    issue: signal.issue?.number ?? null,
    issueUrl: signal.issue?.html_url ?? null,
  }
  if (decision.action !== 'accept' || !process.argv.includes('--apply')) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }
  const promoted = await runAccept(createAcceptIo(dataDir))
  process.stdout.write(
    `${JSON.stringify({
      ...result,
      wikipediaRevId: promoted.record.wikipediaRevId,
      boosters: promoted.record.boosters,
    })}\n`,
  )
}

function isMain() {
  const entry = process.argv[1]
  return Boolean(entry) && fileURLToPath(import.meta.url) === resolve(entry)
}

if (isMain()) await main()
