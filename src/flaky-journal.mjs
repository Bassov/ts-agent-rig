/**
 * FV2-6 quarantine waiver: a PR may add specs to `quality/gates.json`
 * `e2e.flakySpecs` without Owner approval when every added spec is backed by a
 * flaky-journal line in the PR body:
 *
 *   Flaky-journal: e2e/foo.spec.ts https://github.com/<owner>/<repo>/actions/runs/<id>
 *
 * The journal itself lives outside the repo (orchestrator), so the failed
 * `main` run URL is the CI-visible proof. The waiver applies only when the
 * gates.json diff is nothing but flakySpecs edits (additions; removals are
 * free anyway) and every run URL points at the same repo. Each spec needs one
 * run that exists on `main` (not a PR run) and failed or was re-run. Where the
 * run cannot be read (no gh, no token, network) CI refuses the waiver and only
 * a local run, which CI repeats, accepts the URL form.
 */
import { spawnSync } from 'node:child_process'

export const FLAKY_JOURNAL_PREFIX = 'Flaky-journal:'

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
  const out = {}
  for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k])
  return out
}

/**
 * @typedef {(repo: string, runId: string) => { ok: boolean, reason: string } | null} RunVerifier
 * `null` = cannot verify (no gh / no token / network).
 */

/**
 * Decide which flakySpecs additions the journal waives (all or none).
 * @param {unknown} base
 * @param {unknown} head
 * @param {{ prBody?: string, repo?: string, verifyRun?: RunVerifier, requireVerified?: boolean }} opts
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
  const repo = String(opts.repo ?? '').toLowerCase()
  if (!repo) {
    problems.push(`${FLAKY_JOURNAL_PREFIX} ignored: repository unknown`)
    return { allowed, problems }
  }
  for (const spec of added) {
    const proofs = (journal.get(spec) ?? []).filter((p) => p.repo === repo)
    if (proofs.length === 0) {
      problems.push(
        `${FLAKY_JOURNAL_PREFIX} no line with a ${repo} run URL for ${spec}`,
      )
      continue
    }
    const verdicts = proofs.map((p) => ({
      p,
      v: opts.verifyRun ? opts.verifyRun(repo, p.runId) : null,
    }))
    const proven = verdicts.some(({ v }) =>
      v === null ? !opts.requireVerified : v.ok,
    )
    if (!proven) {
      for (const { p, v } of verdicts) {
        problems.push(
          `${FLAKY_JOURNAL_PREFIX} run ${p.runId} for ${spec}: ${v?.reason ?? 'cannot verify (gh could not read the run; rerun the job)'}`,
        )
      }
    }
  }
  if (problems.length === 0) for (const s of added) allowed.add(s)
  return { allowed, problems }
}

/**
 * Verify a run with the gh CLI (uses GH_TOKEN / GITHUB_TOKEN already in env).
 * Proof = run on `main` that failed, or that needed a re-run (attempt > 1:
 * a flaky failure re-run green keeps only the last conclusion).
 * @param {{ run?: typeof spawnSync }} [deps]
 * @returns {RunVerifier}
 */
export function ghRunVerifier(deps = {}) {
  const run = deps.run ?? spawnSync
  return (repo, runId) => {
    const r = run(
      'gh',
      [
        'run',
        'view',
        runId,
        '-R',
        repo,
        '--json',
        'headBranch,conclusion,attempt,event',
      ],
      { encoding: 'utf8' },
    )
    if (r.error || r.status == null) return null
    if (r.status !== 0) {
      return /not found|HTTP 404/i.test(String(r.stderr ?? ''))
        ? { ok: false, reason: 'run not found' }
        : null
    }
    let data
    try {
      data = JSON.parse(String(r.stdout))
    } catch {
      return null
    }
    if (!isRecord(data)) return null
    if (data.headBranch !== 'main') {
      return { ok: false, reason: `run is on ${data.headBranch}, not main` }
    }
    // A fork PR from its own `main` also reports headBranch main.
    if (String(data.event ?? '').startsWith('pull_request')) {
      return { ok: false, reason: `run is a ${data.event} run, not main` }
    }
    if (data.conclusion === 'failure' || Number(data.attempt) > 1) {
      return { ok: true, reason: 'failed on main' }
    }
    return { ok: false, reason: `run concluded ${data.conclusion}` }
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
