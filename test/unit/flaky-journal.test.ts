import { describe, expect, it } from 'vitest'
import { compareGateTrees } from '../../src/check-gate-ratchet.mjs'
import {
  ghRunVerifier,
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
    verifyRun?: (repo: string, id: string) => Verdict
    requireVerified?: boolean
  } = {},
): { ok: boolean; violations: Violation[] } {
  return compareGateTrees(
    { 'quality/gates.json': opts.base ?? gates([]) },
    { 'quality/gates.json': head },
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

  it('ghRunVerifier maps gh output to verdicts', () => {
    const fake = (status: number | null, stdout = '', stderr = '') =>
      ghRunVerifier({ run: () => ({ status, stdout, stderr }) })('o/r', '1')
    expect(fake(0, '{"headBranch":"main","conclusion":"failure","attempt":1}')).toEqual({
      ok: true,
      reason: 'failed on main',
    })
    expect(fake(0, '{"headBranch":"main","conclusion":"success","attempt":2}')?.ok).toBe(true)
    expect(fake(0, '{"headBranch":"main","conclusion":"success","attempt":1}')?.ok).toBe(false)
    expect(fake(0, '{"headBranch":"fix/x","conclusion":"failure","attempt":1}')?.ok).toBe(false)
    expect(
      fake(0, '{"headBranch":"main","conclusion":"failure","attempt":1,"event":"pull_request"}')?.ok,
    ).toBe(false)
    expect(fake(1, '', 'HTTP 404: Not Found')).toEqual({ ok: false, reason: 'run not found' })
    expect(fake(1, '', 'HTTP 403')).toBeNull()
    expect(fake(null)).toBeNull()
    expect(fake(0, 'not json')).toBeNull()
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
