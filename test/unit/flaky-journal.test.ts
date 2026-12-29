import { describe, expect, it } from 'vitest'
import { compareGateTrees } from '../../src/check-gate-ratchet.mjs'
import {
  ghRunVerifier,
  logShowsSpecFailure,
  onlyFlakySpecsChanged,
  parseFlakyJournalLines,
  resolveRepoSlug,
} from '../../src/flaky-journal.mjs'

interface Violation { ruleId: string; message: string }
type Verdict = { ok: boolean; reason: string } | null

const REPO = 'Owner/photobooks'
const RUN = 'https://github.com/Owner/photobooks/actions/runs/123'
const SPEC = 'e2e/a.spec.ts'

const gates = (flakySpecs: string[], retries = 0) =>
  JSON.stringify({
    playwright: { retries, flakyRetries: 2 },
    e2e: { burnInDefault: 10, flakySpecs },
  })

function ratchet(
  head: string,
  prBody: string,
  opts: {
    base?: string
    verifyRun?: (repo: string, id: string, spec: string) => Verdict
    requireVerified?: boolean
    other?: Record<string, string>
  } = {},
): { ok: boolean; violations: Violation[] } {
  return compareGateTrees(
    { 'quality/gates.json': opts.base ?? gates([]) },
    { 'quality/gates.json': head, ...opts.other },
    {
      prBody,
      repo: REPO,
      ...(opts.verifyRun ? { verifyRun: opts.verifyRun } : {}),
      requireVerified: opts.requireVerified ?? false,
    },
  )
}

describe('Flaky-journal waiver for e2e.flakySpecs', () => {
  it('passes a journaled addition', () => {
    const r = ratchet(gates([SPEC]), `Body\nFlaky-journal: ${SPEC} ${RUN}\n`)
    expect(r).toEqual({ ok: true, violations: [] })
  })

  it('fails an addition without a Flaky-journal line', () => {
    const r = ratchet(gates([SPEC]), 'Body only')
    expect(r.ok).toBe(false)
    expect(r.violations.map((v) => v.message)).toContain(
      `quality/gates.json e2e.flakySpecs grew: ${SPEC}`,
    )
  })

  it('fails an addition plus another gates.json weakening', () => {
    const r = ratchet(gates([SPEC], 2), `Flaky-journal: ${SPEC} ${RUN}`)
    expect(r.ok).toBe(false)
    const msgs = r.violations.map((v) => v.message)
    expect(msgs).toContain(`quality/gates.json e2e.flakySpecs grew: ${SPEC}`)
    expect(msgs.some((m) => /changes more than e2e\.flakySpecs/.test(m))).toBe(true)
  })

  it('fails when the line names a different spec', () => {
    const r = ratchet(gates([SPEC]), `Flaky-journal: e2e/b.spec.ts ${RUN}`)
    expect(r.ok).toBe(false)
    expect(r.violations.map((v) => v.message)).toContain(
      `quality/gates.json e2e.flakySpecs grew: ${SPEC}`,
    )
  })

  it('passes a removal without any line', () => {
    const r = ratchet(gates([]), '', { base: gates([SPEC, 'e2e/b.spec.ts']) })
    expect(r).toEqual({ ok: true, violations: [] })
  })

  it('fails a run URL of another repo', () => {
    const r = ratchet(
      gates([SPEC]),
      `Flaky-journal: ${SPEC} https://github.com/other/repo/actions/runs/123`,
    )
    expect(r.ok).toBe(false)
  })

  it('needs a line for every added spec (all or none)', () => {
    const r = ratchet(gates([SPEC, 'e2e/b.spec.ts']), `Flaky-journal: ${SPEC} ${RUN}`)
    const grew = r.violations.filter((v) => /grew/.test(v.message))
    expect(grew).toHaveLength(2)
  })

  it('fails a rejected run; an unverifiable run passes locally only', () => {
    const body = `Flaky-journal: ${SPEC} ${RUN}`
    const rejected = ratchet(gates([SPEC]), body, {
      verifyRun: () => ({ ok: false, reason: 'run concluded success' }),
    })
    expect(rejected.ok).toBe(false)
    expect(rejected.violations.some((v) => /run 123 .*success/.test(v.message))).toBe(true)
    const unknown = ratchet(gates([SPEC]), body, { verifyRun: () => null })
    expect(unknown.ok).toBe(true)
    const inCi = ratchet(gates([SPEC]), body, {
      verifyRun: () => null,
      requireVerified: true,
    })
    expect(inCi.ok).toBe(false)
    expect(inCi.violations.some((v) => /cannot verify/.test(v.message))).toBe(true)
  })

  it('a PR that changes anything but notes next to the list gets no waiver', () => {
    const body = `Flaky-journal: ${SPEC} ${RUN}`
    expect(ratchet(gates([SPEC]), body, { other: { 'docs/roadmap/P1/q.md': 'x' } }).ok).toBe(true)
    const r = ratchet(gates([SPEC]), body, { other: { 'src/a.ts': 'x' } })
    expect(r.ok).toBe(false)
    expect(r.violations.some((v) => /also changes src\/a\.ts/.test(v.message))).toBe(true)
  })

  it('the mirror e2e/flaky.json may change along, only as an exact copy of the list', () => {
    const body = `Flaky-journal: ${SPEC} ${RUN}`
    const withMirror = (text: string) =>
      ratchet(gates([SPEC]), body, { other: { 'e2e/flaky.json': text } })
    expect(withMirror(`[\n  "${SPEC}"\n]\n`)).toEqual({ ok: true, violations: [] })
    for (const bad of [`["${SPEC}", "e2e/b.spec.ts"]`, '[]', '{}', `["${SPEC}"] //`, '']) {
      const r = withMirror(bad)
      expect(r.ok, bad).toBe(false)
      expect(r.violations.some((v) => /also changes e2e\/flaky\.json/.test(v.message)), bad).toBe(true)
    }
    const r = ratchet(gates([SPEC]), body, {
      other: { 'e2e/flaky.json': `["${SPEC}"]`, 'e2e/a.spec.ts': 'x' },
    })
    expect(r.violations.some((v) => /also changes e2e\/a\.spec\.ts/.test(v.message))).toBe(true)
    expect(ratchet(gates([SPEC]), '', { other: { 'e2e/flaky.json': `["${SPEC}"]` } }).ok).toBe(false)
  })

  it('refuses a glob and hands the spec to the verifier', () => {
    const glob = 'e2e/**/*.spec.ts'
    expect(ratchet(gates([glob]), `Flaky-journal: ${glob} ${RUN}`).ok).toBe(false)
    const seen: string[] = []
    ratchet(gates([SPEC]), `Flaky-journal: ${SPEC} ${RUN}`, {
      verifyRun: (repo, id, spec) => {
        seen.push(repo, id, spec)
        return { ok: true, reason: '' }
      },
    })
    expect(seen).toEqual([REPO.toLowerCase(), '123', SPEC])
  })

  it('Owner approval still waives the other weakening', () => {
    const r = ratchet(gates([SPEC], 2), 'Owner-approved scope change: yes')
    expect(r.ok).toBe(true)
  })
})

describe('flaky-journal helpers', () => {
  it('parses lines, ignoring malformed ones and lowercasing the repo', () => {
    const m = parseFlakyJournalLines(
      [
        `Flaky-journal: ${SPEC} ${RUN}/job/9`,
        'Flaky-journal: e2e/x.spec.ts http://github.com/o/r/actions/runs/1',
        'Flaky-journal: e2e/y.spec.ts',
      ].join('\r\n'),
    )
    expect([...m.entries()]).toEqual([[SPEC, [{ repo: 'owner/photobooks', runId: '123' }]]])
  })

  it('onlyFlakySpecsChanged ignores key order and rejects non-objects', () => {
    expect(onlyFlakySpecsChanged({ a: 1, e2e: { flakySpecs: [] } }, { e2e: { flakySpecs: ['x'] }, a: 1 })).toBe(true)
    expect(onlyFlakySpecsChanged({ a: 1 }, { a: 2 })).toBe(false)
    expect(onlyFlakySpecsChanged(null, {})).toBe(false)
  })

  const LOG = [
    `2026-12-19T09:29:40.7355490Z   1) [chromium] › ${SPEC}:299:3 › with motion › grows `,
    '2026-12-19T09:29:40.7355490Z   1 failed',
  ].join('\n')

  it('logShowsSpecFailure reads the failure list, not a mention', () => {
    expect(logShowsSpecFailure(LOG, SPEC)).toBe(true)
    expect(logShowsSpecFailure(LOG.replace('1) ', '\u001b[31m1) '), SPEC)).toBe(true)
    expect(logShowsSpecFailure(LOG, 'e2e/b.spec.ts')).toBe(false)
    expect(logShowsSpecFailure(`Z e2e/b.spec.ts\n  1) [chromium] › ${SPEC}:1:1 › e2e/b.spec.ts:1:1 › x`, 'e2e/b.spec.ts')).toBe(false)
    expect(logShowsSpecFailure(LOG, 'e2e/a_spec.ts')).toBe(false)
  })

  it('logShowsSpecFailure never counts a frame-budget gate', () => {
    const gate = `Z   1) [chromium] › ${SPEC}:40:3 › tray › frame-budget gates › fling stays in budget `
    expect(logShowsSpecFailure(gate, SPEC)).toBe(false)
    expect(logShowsSpecFailure(`${gate}\n${LOG}`, SPEC)).toBe(true)
  })

  describe('ghRunVerifier', () => {
    interface Reply { status: number | null; stdout?: string; stderr?: string }
    const NOW = Date.parse('2026-12-20T00:00:00Z')
    const SHA = 'abcdef0123456789abcdef0123456789abcdef01'
    const good = {
      head_branch: 'main',
      head_sha: SHA,
      workflow_id: 42,
      event: 'push',
      run_attempt: 1,
      conclusion: 'failure',
      created_at: '2026-12-19T09:00:00Z',
    }
    const calls: string[] = []
    const verify = (
      runData: object | Reply,
      {
        jobs = { 1: '7\n' } as Record<number, string>,
        log = { status: 0, stdout: LOG } as Reply,
        spec = SPEC,
        greens = { status: 0, stdout: '1\n2\n' } as Reply,
      } = {},
    ) => {
      calls.length = 0
      const run = (_gh: string, args: string[]): Reply => {
        const key = args.join(' ')
        calls.push(key)
        if (key.includes('/workflows/')) return greens
        if (key.includes('/logs')) {
          if (log.status === 0 && !key.includes('--allow-escape-sequences'))
            return { status: 1, stderr: 'pass --allow-escape-sequences to output it anyway' }
          return log
        }
        const m = /attempts\/(\d+)\/jobs/.exec(key)
        if (m) return { status: 0, stdout: jobs[Number(m[1])] ?? '' }
        return 'status' in runData ? (runData as Reply) : { status: 0, stdout: JSON.stringify(runData) }
      }
      return ghRunVerifier({ run, now: () => NOW } as never)('o/r', '1', spec)
    }

    it('accepts a failure of the spec on main when the same commit also went green', () => {
      expect(verify(good)).toEqual({ ok: true, reason: 'failed and passed on abcdef01' })
      expect(calls.at(-1)).toBe(
        `api repos/o/r/actions/workflows/42/runs?head_sha=${SHA}&status=success&per_page=100 --jq .workflow_runs[] | select(.head_branch == "main") | .id`,
      )
      // attempt 1 red, the re-run (attempt 2) green: no other run needed
      const rerun = verify({ ...good, run_attempt: 2, conclusion: 'success' }, { jobs: { 1: '7', 2: '' }, greens: { status: 1 } })
      expect(rerun).toEqual({ ok: true, reason: 'failed and passed on abcdef01' })
      expect(calls.some((k) => k.includes('/workflows/'))).toBe(false)
    })

    it('rejects a red run whose commit never went green: a failure, not a proven flake', () => {
      for (const greens of [{ status: 0, stdout: '' }, { status: 0, stdout: '1\n' }]) {
        const v = verify(good, { greens })
        expect(v?.ok).toBe(false)
        expect(v?.reason).toBe('no green run of the same commit abcdef01: one red run is a failure, not a proven flake')
      }
    })

    it('rejects a run whose only failure of the spec is a frame-budget gate', () => {
      const log = { status: 0, stdout: `Z   1) [chromium] › ${SPEC}:9:3 › frame-budget gates › pan ` }
      expect(verify({ ...good, conclusion: 'success', run_attempt: 2 }, { jobs: { 1: '7', 2: '' }, log })?.reason).toMatch(/no failed job/)
    })

    it('cannot verify the second result without a sha, a workflow or the run list', () => {
      expect(verify({ ...good, head_sha: undefined })).toBeNull()
      expect(verify({ ...good, head_sha: 'main; rm' })).toBeNull()
      expect(verify({ ...good, workflow_id: undefined })).toBeNull()
      expect(verify(good, { greens: { status: 1, stderr: 'HTTP 403' } })).toBeNull()
    })

    it.each([
      ['another spec failed there', good, { spec: 'e2e/b.spec.ts' }, /no failed job/],
      ['a green re-run without a failure', { ...good, run_attempt: 2 }, { jobs: {} }, /no failed job/],
      ['a branch run', { ...good, head_branch: 'fix/x' }, {}, /not main/],
      ['a PR run from a branch named main', { ...good, event: 'pull_request' }, {}, /pull_request run/],
      ['a Dependabot run', { ...good, event: 'dynamic' }, {}, /dynamic run/],
      ['an old run', { ...good, created_at: '2026-12-01T00:00:00Z' }, {}, /older than 7 days/],
      ['no date', { ...good, created_at: undefined }, {}, /older than/],
      ['a missing run', { status: 1, stderr: 'HTTP 404: Not Found' }, {}, /run not found/],
    ])('rejects %s', (_name, data, opts, reason) => {
      const v = verify(data, opts)
      expect(v?.ok).toBe(false)
      expect(v?.reason).toMatch(reason)
    })

    it('says "cannot verify" when the run or its log cannot be read', () => {
      expect(verify({ status: 1, stderr: 'HTTP 403' })).toBeNull()
      expect(verify({ status: null })).toBeNull()
      expect(verify({ status: 0, stdout: 'not json' })).toBeNull()
      expect(verify(good, { log: { status: 1, stderr: 'HTTP 403: Must have admin rights' } })).toBeNull()
    })
  })

  it('resolveRepoSlug prefers GITHUB_REPOSITORY, else parses origin', () => {
    expect(resolveRepoSlug({ env: { GITHUB_REPOSITORY: 'a/b' } })).toBe('a/b')
    const origin = (status: number, stdout: string) =>
      resolveRepoSlug({ env: {}, run: () => ({ status, stdout }) })
    expect(origin(0, 'git@github.com:Owner/photobooks.git\n')).toBe('Owner/photobooks')
    expect(origin(0, 'https://github.com/Owner/photobooks\n')).toBe('Owner/photobooks')
    expect(origin(1, '')).toBe('')
  })
})
