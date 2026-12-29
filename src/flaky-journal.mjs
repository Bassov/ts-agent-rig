/**
 * FV2-6 quarantine waiver: a PR may add specs to `quality/gates.json`
 * `e2e.flakySpecs` without Owner approval when every added spec is backed by a
 * flaky-journal line in the PR body:
 *
 *   Flaky-journal: e2e/foo.spec.ts https://github.com/<owner>/<repo>/actions/runs/<id>
 *
 * The journal itself lives outside the repo (orchestrator), so the failed
 * `main` run is the CI-visible proof. The PR author writes the line, so the
 * line proves nothing by itself: the log of a failed job of that run must list
 * the spec as failed, the run must be a recent one of this repo's `main`, and
 * the PR must change nothing but flakySpecs (its mirror `e2e/flaky.json` and
 * notes aside), so that it cannot quarantine a spec it breaks itself. Where the run cannot be read (no gh, no
 * token, no `actions: read`, network) CI refuses the waiver; only a local run,
 * which CI repeats, accepts the URL form.
 */
import { spawnSync } from 'node:child_process'

export const FLAKY_JOURNAL_PREFIX = 'Flaky-journal:'

/** A run older than this says nothing about the spec as it is now. */
export const PROOF_MAX_AGE_DAYS = 7
/** Events that run main's own code; a PR run may report headBranch main too. */
const MAIN_EVENTS = Object.freeze(['push', 'schedule', 'workflow_dispatch'])
/** Literal spec paths only: a glob entry would quarantine the whole suite. */
const SPEC_RE = /^e2e\/[\w./-]+\.spec\.ts$/
/** Describe title of the LoAF/frame-budget gates (host playwright.config lanes). */
const FRAME_BUDGET_RE = /frame-budget gates/

/**
 * @param {RegExp} re failure-line pattern whose group 1 is the test title path
 * @param {string} line
 */
function testNotFrameBudget(re, line) {
  const m = re.exec(line)
  return m !== null && !FRAME_BUDGET_RE.test(m[1] ?? '')
}
/** Files a quarantine PR may touch besides quality/gates.json. */
const NOTE_RE = /^(?:docs|openspec)\/.*\.md$/
/** gate-values wants this file equal to `e2e.flakySpecs`, so a quarantine PR has to change both. */
const MIRROR = 'e2e/flaky.json'

const LINE_RE =
  /^Flaky-journal:\s+(\S+)\s+https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)(?:\/\S*)?\s*$/

/**
 * @param {unknown} x
 * @returns {x is Record<string, unknown>}
 */
function isRecord(x) {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

/**
 * @param {string} prBody
 * @returns {Map<string, { repo: string, runId: string }[]>} spec → proofs
 */
export function parseFlakyJournalLines(prBody) {
  /** @type {Map<string, { repo: string, runId: string }[]>} */
  const out = new Map()
  for (const raw of String(prBody ?? '').split(/\r?\n/)) {
    const m = LINE_RE.exec(raw.trim())
    if (!m) continue
    const [, spec, repo, runId] = /** @type {string[]} */ (m)
    const list = out.get(spec) ?? []
    list.push({ repo: repo.toLowerCase(), runId })
    out.set(spec, list)
  }
  return out
}

/**
 * True when base and head gates differ only in `e2e.flakySpecs`.
 * @param {unknown} base
 * @param {unknown} head
 */
export function onlyFlakySpecsChanged(base, head) {
  if (!isRecord(base) || !isRecord(head)) return false
  const strip = (/** @type {Record<string, unknown>} */ g) => {
    const e2e = isRecord(g.e2e) ? { ...g.e2e } : g.e2e
    if (isRecord(e2e)) delete e2e.flakySpecs
    return JSON.stringify(sortKeys({ ...g, e2e }))
  }
  return strip(base) === strip(head)
}

/** @param {unknown} v @returns {unknown} */
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (!isRecord(v)) return v
  /** @type {Record<string, unknown>} */
  const out = Object.create(null) // keeps a `__proto__` key
  for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k])
  return out
}

/**
 * True when head's mirror file is exactly head's `e2e.flakySpecs`, nothing more.
 * @param {Record<string, string | undefined>} headFiles
 */
function mirrorsFlakySpecs(headFiles) {
  try {
    const gates = JSON.parse(headFiles['quality/gates.json'] ?? '')
    const list = gates.e2e.flakySpecs
    return (
      Array.isArray(list) &&
      JSON.stringify(JSON.parse(headFiles[MIRROR] ?? '')) ===
        JSON.stringify(list)
    )
  } catch {
    return false
  }
}

/**
 * Files other than gates.json, its flakySpecs mirror and notes that differ between the trees.
 * @param {Record<string, string | undefined>} baseFiles
 * @param {Record<string, string | undefined>} headFiles
 * @param {{ baseEntries?: Record<string, string>, headEntries?: Record<string, string> }} [trees]
 *   `listTree` of both sides: also shows a changed mode and bytes that decode alike
 * @returns {string[]}
 */
export function filesBesideQuarantine(baseFiles, headFiles, trees = {}) {
  const base = trees.baseEntries ?? baseFiles
  const head = trees.headEntries ?? headFiles
  return [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .filter(
      (p) =>
        p !== 'quality/gates.json' &&
        !NOTE_RE.test(p) &&
        base[p] !== head[p] &&
        !(p === MIRROR && mirrorsFlakySpecs(headFiles)),
    )
    .sort()
}

/**
 * @typedef {(repo: string, runId: string, spec: string) => { ok: boolean, reason: string } | null} RunVerifier
 * `null` = cannot verify (no gh / no token / network).
 */

/**
 * Decide which flakySpecs additions the journal waives (all or none).
 * @param {unknown} base
 * @param {unknown} head
 * @param {{ prBody?: string, repo?: string, verifyRun?: RunVerifier, requireVerified?: boolean, otherFiles?: string[] }} opts
 *   `otherFiles`: what else the PR changes (filesBesideQuarantine)
 *   `requireVerified` (CI): a run that cannot be checked is not a proof
 * @returns {{ allowed: Set<string>, problems: string[] }}
 */
export function journaledFlakyAdditions(base, head, opts) {
  /** @type {Set<string>} */
  const allowed = new Set()
  /** @type {string[]} */
  const problems = []
  const bList = isRecord(base) && isRecord(base.e2e) ? base.e2e.flakySpecs : []
  const hList = isRecord(head) && isRecord(head.e2e) ? head.e2e.flakySpecs : []
  if (!Array.isArray(bList) || !Array.isArray(hList)) {
    return { allowed, problems }
  }
  const added = hList.filter((s) => !bList.includes(s)).map(String)
  if (added.length === 0) return { allowed, problems }
  const journal = parseFlakyJournalLines(opts.prBody ?? '')
  if (journal.size === 0) return { allowed, problems }

  if (!onlyFlakySpecsChanged(base, head)) {
    problems.push(
      `${FLAKY_JOURNAL_PREFIX} ignored: quality/gates.json changes more than e2e.flakySpecs`,
    )
    return { allowed, problems }
  }
  const others = opts.otherFiles ?? []
  if (others.length > 0) {
    problems.push(
      `${FLAKY_JOURNAL_PREFIX} ignored: a quarantine PR changes only e2e.flakySpecs, this one also changes ${others.slice(0, 3).join(', ')}${others.length > 3 ? ` and ${others.length - 3} more` : ''}`,
    )
    return { allowed, problems }
  }
  const repo = String(opts.repo ?? '').toLowerCase()
  if (!repo) {
    problems.push(`${FLAKY_JOURNAL_PREFIX} ignored: repository unknown`)
    return { allowed, problems }
  }
  for (const spec of added) {
    if (!SPEC_RE.test(spec)) {
      problems.push(
        `${FLAKY_JOURNAL_PREFIX} ${spec} is not a literal e2e/**/*.spec.ts path`,
      )
      continue
    }
    const proofs = (journal.get(spec) ?? []).filter((p) => p.repo === repo)
    if (proofs.length === 0) {
      problems.push(
        `${FLAKY_JOURNAL_PREFIX} no line with a ${repo} run URL for ${spec}`,
      )
      continue
    }
    const verdicts = proofs.map((p) => ({
      p,
      v: opts.verifyRun ? opts.verifyRun(repo, p.runId, spec) : null,
    }))
    const proven = verdicts.some(({ v }) =>
      v === null ? !opts.requireVerified : v.ok,
    )
    if (!proven) {
      for (const { p, v } of verdicts) {
        problems.push(
          `${FLAKY_JOURNAL_PREFIX} run ${p.runId} for ${spec}: ${v?.reason ?? 'cannot verify (gh could not read the run or its logs; the job needs actions: read)'}`,
        )
      }
    }
  }
  if (problems.length === 0) for (const s of added) allowed.add(s)
  return { allowed, problems }
}

/**
 * True when a Playwright log lists the spec among its failures:
 * `  1) [chromium] › e2e/foo.spec.ts:12:3 › title`.
 * @param {string} log Actions job log (timestamps, ANSI colours)
 * @param {string} spec
 */
export function logShowsSpecFailure(log, spec) {
  const name = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(
    `^(?:\\S+Z\\s)?\\s*\\d+\\) \\[[^\\]]+\\] › ${name}:\\d+:\\d+ › (.*)$`,
  )
  return String(log)
    .split('\n')
    .some((l) =>
      // A frame-budget gate measures the machine, not the spec: never a flake.
      testNotFrameBudget(re, l.replace(/^\uFEFF/, '').replace(/\u001b\[[0-9;]*m/g, '')),
    )
}

/**
 * Verify a run with the gh CLI (GH_TOKEN / GITHUB_TOKEN from env; job logs
 * need `actions: read`). Every attempt is read: a flaky failure re-run green
 * keeps only the last conclusion.
 * @param {{ run?: typeof spawnSync, now?: () => number }} [deps]
 * @returns {RunVerifier}
 */
export function ghRunVerifier(deps = {}) {
  const run = deps.run ?? spawnSync
  const now = deps.now ?? Date.now
  /** @type {Map<string, { status: number | null, out: string, err: string }>} */
  const cache = new Map()
  const api = (/** @type {string[]} */ ...args) => {
    const key = args.join(' ')
    const hit = cache.get(key)
    if (hit) return hit
    const r = run('gh', ['api', ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    })
    const res = {
      status: r.error ? null : r.status,
      out: String(r.stdout ?? ''),
      err: String(r.stderr ?? ''),
    }
    cache.set(key, res)
    return res
  }
  const jobLog = (/** @type {string} */ p) => {
    const r = api(p)
    // Newer gh refuses to print colour codes without this flag, older gh has no such flag.
    return r.status !== 0 && /allow-escape-sequences/.test(r.err)
      ? api('--allow-escape-sequences', p)
      : r
  }

  return (repo, runId, spec) => {
    const base = `repos/${repo}/actions/runs/${runId}`
    const r = api(base)
    if (r.status !== 0) {
      return r.status !== null && /not found|HTTP 404/i.test(r.err)
        ? { ok: false, reason: 'run not found' }
        : null
    }
    let data
    try {
      data = JSON.parse(r.out)
    } catch {
      return null
    }
    if (!isRecord(data)) return null
    if (data.head_branch !== 'main') {
      return { ok: false, reason: `run is on ${data.head_branch}, not main` }
    }
    if (!MAIN_EVENTS.includes(String(data.event))) {
      return { ok: false, reason: `run is a ${data.event} run, not main's own` }
    }
    const ageDays = (now() - Date.parse(String(data.created_at))) / 86_400_000
    if (!(ageDays <= PROOF_MAX_AGE_DAYS)) {
      return {
        ok: false,
        reason: `run is older than ${PROOF_MAX_AGE_DAYS} days`,
      }
    }
    let unread = false
    let failed = false
    for (let n = Number(data.run_attempt) || 1; n >= 1 && !failed; n--) {
      const jobs = api(
        '--paginate',
        `${base}/attempts/${n}/jobs?per_page=100`,
        '--jq',
        '.jobs[] | select(.conclusion == "failure") | .id',
      )
      if (jobs.status !== 0) {
        unread = true
        continue
      }
      for (const id of jobs.out.split(/\s+/).filter(Boolean)) {
        const log = jobLog(`repos/${repo}/actions/jobs/${id}/logs`)
        if (log.status !== 0) unread = true
        else if (logShowsSpecFailure(log.out, spec)) {
          failed = true
          break
        }
      }
    }
    if (!failed) {
      return unread
        ? null
        : { ok: false, reason: 'no failed job of the run lists this spec' }
    }
    // Proven flaky only when the same commit gave both results: a re-run of
    // this run went green, or another run of the same workflow on that sha did.
    const sha = String(data.head_sha ?? '')
    if (data.conclusion === 'success')
      return { ok: true, reason: `failed and passed on ${sha.slice(0, 8)}` }
    if (!/^[0-9a-f]{7,40}$/.test(sha) || !data.workflow_id) return null
    const green = api(
      `repos/${repo}/actions/workflows/${String(data.workflow_id)}/runs?head_sha=${sha}&status=success&per_page=100`,
      '--jq',
      '.workflow_runs[] | select(.head_branch == "main") | .id',
    )
    if (green.status !== 0) return null
    if (green.out.split(/\s+/).some((id) => id && id !== String(runId)))
      return { ok: true, reason: `failed and passed on ${sha.slice(0, 8)}` }
    return {
      ok: false,
      reason: `no green run of the same commit ${sha.slice(0, 8)}: one red run is a failure, not a proven flake`,
    }
  }
}

/**
 * Repo slug for the waiver: GITHUB_REPOSITORY in CI, else origin's URL.
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, run?: typeof spawnSync }} [opts]
 * @returns {string}
 */
export function resolveRepoSlug(opts = {}) {
  const env = opts.env ?? process.env
  if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY
  const run = opts.run ?? spawnSync
  const r = run('git', ['remote', 'get-url', 'origin'], {
    cwd: opts.cwd,
    encoding: 'utf8',
  })
  if (r.status !== 0) return ''
  const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/.exec(
    String(r.stdout),
  )
  return m?.[1] ?? ''
}
