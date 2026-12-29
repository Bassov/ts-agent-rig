import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultExec, run } from '../../src/agent.mjs'
import {
  e2eRows,
  finishOldCodeGate,
  guardReason,
  isTestPath,
  itemKind,
  loadRow,
  planFromDiff,
  renderOldCodeSection,
  unitRows,
  uncaught,
  whyLine,
  withOldCodeSection,
} from '../../src/finish-old-code.mjs'
import { gitExec, gitTestEnv } from '../../src/git-test-helper.mjs'

type Res = { code: number; stdout: string; stderr: string }
type Opts = { env?: NodeJS.ProcessEnv; cwd?: string }

const RIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** The env a child vitest gets: the parent run's own VITEST_* keys left out. */
function childEnv(): NodeJS.ProcessEnv {
  const env = gitTestEnv()
  for (const k of Object.keys(env)) if (k.startsWith('VITEST') || k === 'NODE_OPTIONS') delete env[k]
  return env
}

function write(root: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
}

const BUGGY = 'export const sum = (a, b) => a - b\n'
const FIXED = 'export const sum = (a, b) => a + b\n'
const testFile = (lines: string[]) =>
  [`import { expect, test } from 'vitest'`, `import { sum } from './sum.mjs'`, ...lines, ''].join('\n')
/** Passes on the bug too: 2 - 0 = 2 + 0. */
const WEAK = `test('adds zero', () => expect(sum(2, 0)).toBe(2))`
/** Fails on the bug: 2 - 3 = -1. */
const CATCHING = `test('adds two numbers', () => expect(sum(2, 3)).toBe(5))`

/**
 * A real git repo: main holds the bug and a weak test, `origin/main` points
 * there; the branch fixes `src/sum.mjs` and adds `branchFiles`. The rig's
 * own node_modules (vitest) is linked in, as a host's would be.
 */
function repo(branch: string, branchFiles: Record<string, string>, fixed = true): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'old-code-'))
  dirs.push(d)
  gitExec(['init', '-q', '-b', 'main'], d)
  write(d, {
    '.gitignore': 'node_modules\n',
    '.nvmrc': `${process.versions.node.split('.')[0]}\n`,
    'docs/roadmap.md': '# Roadmap\n',
    'src/sum.mjs': BUGGY,
    'src/sum.test.mjs': testFile([WEAK]),
  })
  fs.symlinkSync(path.join(RIG, 'node_modules'), path.join(d, 'node_modules'))
  gitExec(['add', '-A'], d)
  gitExec(['commit', '-q', '-m', 'base'], d)
  gitExec(['update-ref', 'refs/remotes/origin/main', 'HEAD'], d)
  gitExec(['checkout', '-q', '-b', branch], d)
  write(d, { ...(fixed ? { 'src/sum.mjs': FIXED } : {}), ...branchFiles })
  gitExec(['add', '-A'], d)
  gitExec(['commit', '-q', '-m', 'branch'], d)
  return d
}

/** Real git and vitest; `git push` and `gh` are stood in for (`existing`: the PR's body). */
function finishExec(bodies: string[], calls: string[], existing?: string) {
  return (file: string, args: string[], opts: Opts = {}): Res => {
    const key = `${file} ${args.join(' ')}`
    calls.push(key)
    if (file === 'git' && args[0] === 'push') return { code: 0, stdout: '', stderr: '' }
    if (key.startsWith('gh pr list'))
      return { code: 0, stdout: existing === undefined ? '' : '{"number":7,"url":"https://github.com/o/r/pull/7"}', stderr: '' }
    if (key.startsWith('gh pr view')) return { code: 0, stdout: existing ?? '', stderr: '' }
    if (key.startsWith('gh pr edit')) {
      bodies.push(fs.readFileSync(args[args.indexOf('--body-file') + 1]!, 'utf8'))
      return { code: 0, stdout: '', stderr: '' }
    }
    if (key.startsWith('gh pr create')) {
      bodies.push(fs.readFileSync(args[args.indexOf('--body-file') + 1]!, 'utf8'))
      return { code: 0, stdout: 'https://github.com/o/r/pull/1\n', stderr: '' }
    }
    if (file === 'gh') return { code: 1, stdout: '', stderr: `unhandled: ${key}` }
    return defaultExec(file, args, { ...opts, env: { ...childEnv(), ...opts.env } })
  }
}

function finish(root: string, existing?: string) {
  const bodies: string[] = []
  const calls: string[] = []
  const r = run(['finish', '--json', '--root', root, '--title', 't'], {
    cwd: root,
    env: { ...childEnv(), E2E_PREPUSH_REPEATS: '0' },
    exec: finishExec(bodies, calls, existing),
    isGreenTreeStampCurrent: () => false,
  } as never)
  return { r, j: JSON.parse(r.out ?? r.err ?? '{}'), bodies, calls }
}

describe('finish old-code check (real git, real vitest)', () => {
  it('stops the finish of a fix whose test does not catch it: the test passes on the old code', () => {
    const root = repo('fix/sum', { 'src/sum.test.mjs': testFile([WEAK, WEAK.replace('adds zero', 'adds zero twice')]) })
    const { r, j, calls } = finish(root)
    expect(r.code, r.err).toBe(1)
    expect(j.stage).toBe('old-code')
    expect(j.summary).toContain('Nothing was pushed')
    expect(j.summary).toContain('src/sum.test.mjs: all 2 tests pass on the old code')
    expect(j.oldCode.rows).toEqual([
      { test: 'src/sum.test.mjs', fails: 'no', reason: 'all 2 tests pass on the old code' },
    ])
    expect(calls.some((c) => c.startsWith('git push'))).toBe(false)
    // The old tree was a worktree of its own; it is gone and the checkout is untouched.
    expect(gitExec(['worktree', 'list'], root).trim().split('\n')).toHaveLength(1)
    expect(gitExec(['status', '--porcelain'], root)).toBe('')
    expect(fs.readFileSync(path.join(root, 'src/sum.mjs'), 'utf8')).toBe(FIXED)
  })

  it('lets a fix whose test fails on the old code through; the table and the time are in the PR body', () => {
    const root = repo('fix/sum', { 'src/sum.test.mjs': testFile([WEAK, CATCHING]) })
    const { r, j, bodies } = finish(root)
    expect(r.code, r.err).toBe(0)
    expect(j.oldCode.status).toBe('pass')
    expect(j.oldCode.rows[0]).toMatchObject({ test: 'src/sum.test.mjs', fails: 'yes' })
    expect(j.oldCode.rows[0].reason).toMatch(/^1 of 2 fail: adds two numbers: AssertionError: expected -1 to be 5/)
    const body = bodies[0]!
    expect(body).toContain('## Tests on the old code')
    expect(body).toMatch(/Time: \d+ s\./)
    expect(body).toContain('| Test | Fails on the old code | Reason |')
    expect(body).toMatch(/\| `src\/sum\.test\.mjs` \| yes \| 1 of 2 fail: adds two numbers/)
    expect(body.indexOf('## Tests on the old code')).toBeLessThan(body.indexOf('## Metrics'))
  })

  it('an existing PR gets the table before its Metrics; the next finish replaces it, never twice', () => {
    const root = repo('fix/sum', { 'src/sum.test.mjs': testFile([CATCHING]) })
    const first = finish(root, '## Summary\n\nby hand\n\n## Metrics\n\n- wall_time_sec: 1\n')
    expect(first.r.code, first.r.err).toBe(0)
    const body = first.bodies[0]!
    expect(body).toMatch(/^## Summary\n\nby hand\n\n## Tests on the old code\n\n[\s\S]*\| `src\/sum\.test\.mjs` \| yes \|[\s\S]*\n\n## Metrics\n\n- wall_time_sec: 1\n$/)
    const again = finish(root, body)
    expect(again.bodies[0]!.match(/## Tests on the old code/g)).toHaveLength(1)
    expect(again.bodies[0]).toContain('Time: cached (the run took')
  })

  it('shows a non-fix item\'s test that passes on the old code, and does not stop it', () => {
    const root = repo('feat/sum', { 'src/sum.test.mjs': testFile([WEAK, WEAK.replace('adds zero', 'again')]) })
    const { r, j, bodies } = finish(root)
    expect(r.code, r.err).toBe(0)
    expect(j.oldCode).toMatchObject({ status: 'pass', kind: 'other' })
    expect(bodies[0]).toContain('shown only (not a fix item)')
    expect(bodies[0]).toContain('| `src/sum.test.mjs` | no | all 2 tests pass on the old code |')
  })

  it('counts a test of a new module as failing (cannot run on the old code); a guard mark with its why passes', () => {
    const root = repo('fix/sum', {
      'src/mul.mjs': 'export const mul = (a, b) => a * b\n',
      'src/mul.test.mjs': `import { expect, test } from 'vitest'\nimport { mul } from './mul.mjs'\ntest('m', () => expect(mul(2, 3)).toBe(6))\n`,
      'src/sum.test.mjs': `// old-code-guard: adding zero worked before the fix and must keep working\n${testFile([WEAK, 'test(\'b\', () => expect(sum(1, 0)).toBe(1))'])}`,
    })
    const g = finishOldCodeGate({
      root,
      env: childEnv(),
      kind: 'fix',
      statePath: path.join(root, '.git', 'old-code.json'),
      run: (file, args, opts = {}) => defaultExec(file, args, { cwd: root, ...opts, env: { ...childEnv(), ...opts.env } }),
    })
    expect(g.status).toBe('pass')
    expect(g.rows[0]).toMatchObject({ test: 'src/mul.test.mjs', fails: 'yes' })
    expect(g.rows[0]!.reason).toMatch(/^cannot run on the old code: .*mul\.mjs/)
    expect(g.rows[1]).toEqual({
      test: 'src/sum.test.mjs',
      fails: 'no',
      reason: 'guard of existing behaviour: adding zero worked before the fix and must keep working',
      guard: true,
    })
    expect(renderOldCodeSection(g)).toContain('| `src/sum.test.mjs` | no (guard) | guard of existing behaviour')
  })

  it('caches a run per merge base, tree and test list; a fix branch with no product change is not run', () => {
    const root = repo('fix/sum', { 'src/sum.test.mjs': testFile([CATCHING]) })
    const statePath = path.join(root, '.git', 'old-code.json')
    let vitestRuns = 0
    const gate = (env: NodeJS.ProcessEnv = {}) =>
      finishOldCodeGate({
        root,
        env: { ...childEnv(), ...env },
        kind: 'fix',
        statePath,
        run: (file, args, opts = {}) => {
          if (args.some((a) => a.endsWith('vitest.mjs'))) vitestRuns++
          return defaultExec(file, args, { cwd: root, ...opts, env: { ...childEnv(), ...opts.env } })
        },
      })
    expect(gate()).toMatchObject({ status: 'pass', cached: false })
    expect(gate()).toMatchObject({ status: 'pass', cached: true })
    expect(vitestRuns).toBe(1)
    expect(gate({ OLD_CODE_CHECK: '0' })).toMatchObject({ status: 'skip', detail: 'turned off (OLD_CODE_CHECK=0)' })
    const testOnly = repo('fix/test-only', { 'src/sum.test.mjs': testFile([WEAK, WEAK]) }, false)
    expect(
      finishOldCodeGate({
        root: testOnly,
        env: childEnv(),
        kind: 'fix',
        statePath,
        run: (file, args, opts = {}) => defaultExec(file, args, { cwd: testOnly, ...opts }),
      }),
    ).toMatchObject({ status: 'skip', detail: 'the branch changes no product code', rows: [] })
  })
})

describe('old-code pieces', () => {
  it('planFromDiff: tests from the branch, the rest stays old; renames and deletes', () => {
    const p = planFromDiff(
      [
        'M\tsrc/a.ts',
        'M\tsrc/a.test.ts',
        'A\tsrc/b.test.tsx',
        'A\tsrc/x.test-helpers.ts',
        'D\tsrc/gone.test.ts',
        'R087\tsrc/old.test.ts\tsrc/new.test.ts',
        'A\te2e/new.spec.ts',
        'M\te2e/fixtures/f.ts',
        'M\te2e/quarantined.spec.ts',
        'A\ttest/unit/rig.test.ts',
        '',
      ].join('\n'),
      { flaky: ['e2e/quarantined.spec.ts'] },
    )
    expect(p.product).toBe(true)
    expect(p.unit).toEqual(['src/a.test.ts', 'src/b.test.tsx', 'src/new.test.ts', 'test/unit/rig.test.ts'])
    expect(p.e2e).toEqual(['e2e/new.spec.ts'])
    expect(p.overlay).toContain('src/x.test-helpers.ts')
    expect(p.overlay).toContain('e2e/fixtures/f.ts')
    expect(p.overlay).not.toContain('src/a.ts')
    expect(p.remove).toEqual(['src/gone.test.ts', 'src/old.test.ts'])
    expect(planFromDiff('M\tsrc/a.test.ts\nA\te2e/fixtures/x.json\n', { flaky: [] }).product).toBe(false)
    expect(isTestPath('src/core/__snapshots__/a.snap')).toBe(true)
    expect(isTestPath('scripts/vitest.setup.mjs')).toBe(false)
  })

  it('itemKind: the task tag decides, else a fix/ branch', () => {
    expect(itemKind({ tag: 'fix' }, 'feat/x')).toBe('fix')
    expect(itemKind({ tag: 'process' }, 'fix/x')).toBe('other')
    expect(itemKind(null, 'fix/x')).toBe('fix')
    expect(itemKind(null, 'feat/x')).toBe('other')
  })

  it('guardReason: one line of why; a bare mark has none', () => {
    expect(guardReason('// old-code-guard: the copy rule held before\ntest()')).toBe('the copy rule held before')
    expect(guardReason('/* old-code-guard: kept */')).toBe('kept')
    expect(guardReason('// old-code-guard:\n')).toBe('')
    expect(guardReason('test()')).toBeNull()
  })

  it('unitRows / loadRow: failing, passing, a missing module, another load error, a crashed worker', () => {
    const dir = '/w'
    const report = {
      testResults: [
        { name: '/w/a.test.ts', status: 'failed', message: '', assertionResults: [{ status: 'passed' }, { status: 'failed', fullName: 'A b', failureMessages: ['\u001b[31mAssertionError: x\nat y'] }] },
        { name: '/w/b.test.ts', status: 'passed', message: '', assertionResults: [{ status: 'passed' }] },
        { name: '/w/c.test.ts', status: 'failed', message: "Failed to load url ./new.ts (resolved id: ./new.ts) in /w/c.test.ts", assertionResults: [] },
        { name: '/w/d.test.ts', status: 'failed', message: "Cannot read properties of undefined (reading 'configureGlobal')", assertionResults: [] },
        { name: '/w/e.test.ts', status: 'failed', message: '', assertionResults: [{ status: 'pending' }] },
        { name: '/w/f.test.ts', status: 'passed', message: '', assertionResults: [{ status: 'skipped' }] },
      ],
    }
    const rows = unitRows(report, ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.ts', 'g.test.ts'], [dir])
    expect(rows.map((r) => r.fails)).toEqual(['yes', 'no', 'yes', '?', 'yes', '?', '?'])
    expect(rows[0]!.reason).toBe('1 of 2 fail: A b: AssertionError: x')
    expect(rows[1]!.reason).toBe('its 1 test passes on the old code')
    expect(rows[2]!.reason).toMatch(/^cannot run on the old code: Failed to load url/)
    expect(rows[3]!.reason).toMatch(/^no result: does not load on the old code: Cannot read/)
    expect(rows[4]!.reason).toMatch(/crashed on the old code/)
    expect(rows[6]!.reason).toBe('no result: vitest did not run it')
    expect(loadRow('x', 'SyntaxError: The requested module does not provide an export named y').fails).toBe('yes')
    expect(uncaught(rows).map((r) => r.test)).toEqual(['b.test.ts', 'd.test.ts', 'f.test.ts', 'g.test.ts'])
  })

  it('e2eRows: nested suites, a load error, a run that never started', () => {
    const report = {
      suites: [
        { file: 'a.spec.ts', specs: [], suites: [{ specs: [{ title: 't1', file: 'a.spec.ts', tests: [{ status: 'unexpected', results: [{ error: { message: 'Error: expect(locator).toBeVisible() failed\n…' } }] }] }, { title: 't2', file: 'a.spec.ts', tests: [{ status: 'expected' }] }] }] },
        { file: 'sub/b.spec.ts', specs: [{ title: 'u', file: 'sub/b.spec.ts', tests: [{ status: 'expected' }] }] },
      ],
      errors: [{ message: "Error: Cannot find module '../src/new'", location: { file: '/w/e2e/c.spec.ts' } }],
    }
    expect(e2eRows(report, ['e2e/a.spec.ts', 'e2e/sub/b.spec.ts', 'e2e/c.spec.ts'])).toEqual([
      { test: 'e2e/a.spec.ts', fails: 'yes', reason: '1 of 2 fail: t1: Error: expect(locator).toBeVisible() failed' },
      { test: 'e2e/sub/b.spec.ts', fails: 'no', reason: 'its 1 test passes on the old code' },
      { test: 'e2e/c.spec.ts', fails: 'yes', reason: "cannot run on the old code: Error: Cannot find module '../src/new'" },
    ])
    expect(e2eRows({ suites: [], errors: [{ message: 'Error: Process from config.webServer was not able to start.' }] }, ['e2e/a.spec.ts'])).toEqual([
      { test: 'e2e/a.spec.ts', fails: '?', reason: 'no result: Error: Process from config.webServer was not able to start.' },
    ])
  })

  it('whyLine picks the error line of a failed run', () => {
    expect(whyLine({ stdout: '}\n', stderr: '[WebServer] x\nError: spawn playwright ENOENT\n  at y\n' })).toBe('Error: spawn playwright ENOENT')
    expect(whyLine({ stdout: 'last\n', stderr: '' })).toBe('last')
  })

  it('withOldCodeSection replaces the section, else goes before Metrics, else at the end', () => {
    const sec = '## Tests on the old code\n\nNew.\n'
    expect(withOldCodeSection('## Summary\n\n- a\n\n## Metrics\n\n- x\n', sec)).toBe('## Summary\n\n- a\n\n## Tests on the old code\n\nNew.\n\n## Metrics\n\n- x\n')
    expect(withOldCodeSection('## Summary\n\n## Tests on the old code\n\nOld.\n\n## Follow-ups\n\n- f\n', sec)).toBe('## Summary\n\n## Tests on the old code\n\nNew.\n\n## Follow-ups\n\n- f\n')
    expect(withOldCodeSection('## Summary\n\n## Tests on the old code\n\nOld.\n', sec)).toBe('## Summary\n\n## Tests on the old code\n\nNew.\n')
    expect(withOldCodeSection('## Summary\n', sec)).toBe('## Summary\n\n## Tests on the old code\n\nNew.\n')
  })

  it('renderOldCodeSection: not run, cached, and escaped cells', () => {
    expect(renderOldCodeSection({ status: 'skip', kind: 'fix', rows: [], detail: 'no added or changed test', seconds: 0 })).toBe(
      '## Tests on the old code\n\nNot run: no added or changed test. Time: 0 s.\n',
    )
    const s = renderOldCodeSection({
      status: 'pass',
      kind: 'fix',
      base: 'abcdef0123456789',
      rows: [{ test: 'a.test.ts', fails: 'yes', reason: `x | y\n${'z'.repeat(200)}` }],
      detail: '',
      seconds: 9,
      cached: true,
    })
    expect(s).toContain('merge base `abcdef012345` (fix item: a test that does not fail there stops the finish). Time: cached (the run took 9 s).')
    expect(s).toMatch(/\| `a\.test\.ts` \| yes \| x \\\| y z+\.\.\. \|/)
  })
})
