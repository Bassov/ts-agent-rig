import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { run } from '../../src/agent.mjs'
import {
  changedSpecs,
  E2E_PREPUSH_REPEATS,
  failureTail,
  finishE2eRepeatGate,
  resolvePrePushRepeats,
} from '../../src/finish-e2e-repeat.mjs'

type Res = { code: number; stdout: string; stderr: string }
type Call = { file: string; args: string[]; env?: NodeJS.ProcessEnv }

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const SPEC = 'e2e/flaky-one-in-four.spec.ts'

/** A Playwright host with the given spec files on disk. */
function host(files: string[] = [SPEC]): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-repeat-'))
  dirs.push(d)
  fs.mkdirSync(path.join(d, '.git'))
  fs.mkdirSync(path.join(d, 'docs'))
  fs.writeFileSync(path.join(d, '.nvmrc'), '22\n')
  fs.writeFileSync(path.join(d, 'docs', 'roadmap.md'), '# Roadmap\n')
  fs.writeFileSync(path.join(d, 'playwright.config.ts'), 'export default {}\n')
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true })
    fs.writeFileSync(path.join(d, f), "test('x', () => {})\n")
  }
  return d
}

const ok = (stdout = ''): Res => ({ code: 0, stdout, stderr: '' })

/**
 * Stand-in for Playwright running one spec `--repeat-each=N` times where the
 * spec fails on every 4th repeat (made flaky on purpose, 1 of 4).
 * `--max-failures=1` stops at the first failure.
 */
function playwrightOneInFour(args: string[]): Res {
  const n = Number(/^--repeat-each=(\d+)$/.exec(args.find((a) => a.startsWith('--repeat-each=')) ?? '')?.[1] ?? 1)
  const dots: string[] = []
  for (let i = 0; i < n; i++) {
    if (i % 4 === 3) {
      dots.push('F')
      return { code: 1, stdout: `${dots.join('')}\n  1) [chromium] › ${SPEC}:1:1 › x (repeat${i})\n  1 failed`, stderr: '' }
    }
    dots.push('·')
  }
  return ok(`${dots.join('')}\n  ${n} passed`)
}

function gateRun(root: string, diff: string, playwright: (args: string[]) => Res, calls: Call[] = []) {
  return (file: string, args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): Res => {
    calls.push({ file, args: [...args], env: opts.env })
    const key = `${file} ${args.join(' ')}`
    if (key.startsWith('git diff --name-only')) return ok(diff)
    if (key.startsWith('git rev-parse HEAD^{tree}')) return ok('tree1\n')
    if (args.includes('playwright')) return playwright(args)
    return { code: 1, stdout: '', stderr: `unhandled: ${key}` }
  }
}

describe('finish e2e repeat gate', () => {
  it('stops agent finish before the push when a spec fails 1 run in 4', () => {
    const root = host()
    const calls: Call[] = []
    const exec = (file: string, args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): Res => {
      calls.push({ file, args: [...args], env: opts.env })
      const key = `${file} ${args.join(' ')}`
      if (key === 'node -v') return ok('v22.23.3\n')
      if (key.includes('command -v pnpm')) return ok()
      if (key.startsWith('git status --porcelain')) return ok()
      if (key.startsWith('git branch --show-current')) return ok('feat/demo\n')
      if (key.startsWith('git rev-list --count origin/main..HEAD')) return ok('1\n')
      if (key.startsWith('git rev-parse --git-path')) return ok(`.git/${args.at(-1)}\n`)
      if (key.startsWith('git diff --name-only')) return ok(`${SPEC}\nsrc/x.ts\n`)
      if (key.startsWith('git rev-parse HEAD^{tree}')) return ok('tree1\n')
      if (args.includes('playwright')) return playwrightOneInFour(args)
      if (key.startsWith('git push')) return ok()
      return { code: 1, stdout: '', stderr: `unhandled: ${key}` }
    }
    const r = run(['finish', '--json', '--root', root, '--title', 't'], {
      cwd: root,
      env: {},
      exec,
      isGreenTreeStampCurrent: () => false,
    } as never)
    expect(r.code, r.err).toBe(1)
    const j = JSON.parse(r.out)
    expect(j.ok).toBe(false)
    expect(j.stage).toBe('e2e-repeat')
    expect(j.e2eRepeat).toEqual({ repeats: 16, specs: [SPEC] })
    expect(j.summary).toContain('Nothing was pushed')
    expect(j.summary).toContain(`1) [chromium] › ${SPEC}`)
    expect(calls.some((c) => c.file === 'git' && c.args[0] === 'push')).toBe(false)
    expect(fs.existsSync(path.join(root, '.git', 'agent-finish-push-failures.json'))).toBe(false)
  })

  it('the measured count catches a 1-in-4 flake; a run below 4 repeats would not', () => {
    expect(E2E_PREPUSH_REPEATS).toBe(16)
    expect(playwrightOneInFour(['--repeat-each=16']).code).toBe(1)
    expect(playwrightOneInFour(['--repeat-each=3']).code).toBe(0)
  })

  it('runs only added/changed specs, flaky-listed ones out, functional lane, stop at the first failure', () => {
    const root = host([SPEC, 'e2e/b.spec.ts', 'e2e/quarantined.spec.ts'])
    const calls: Call[] = []
    const g = finishE2eRepeatGate({
      root,
      env: { KEEP: '1' },
      statePath: path.join(root, '.git', 'state.json'),
      loadFlaky: () => ['e2e/quarantined.spec.ts'],
      run: gateRun(
        root,
        ['e2e/b.spec.ts', SPEC, 'e2e/quarantined.spec.ts', 'e2e/fixtures/x.ts', 'e2e/gone.spec.ts', 'e2e/b.spec.ts', ''].join('\n'),
        () => ok(),
        calls,
      ),
    })
    expect(g).toEqual({ status: 'pass', repeats: 16, specs: ['e2e/b.spec.ts', SPEC], detail: '' })
    const pw = calls.find((c) => c.args.includes('playwright'))!
    expect(pw.file).toBe(process.execPath)
    expect(pw.args.slice(1)).toEqual([
      'playwright',
      'test',
      '--project=chromium',
      '--workers=1',
      '--repeat-each=16',
      '--max-failures=1',
      '--reporter=dot',
      'e2e/b.spec.ts',
      SPEC,
    ])
    expect(pw.args[0]).toMatch(/with-playwright-env\.mjs$/)
    expect(pw.env).toEqual({ KEEP: '1', E2E_LANE: 'functional' })
    expect(calls[0]!.args).toEqual(['diff', '--name-only', '--diff-filter=ACMR', 'origin/main...HEAD'])
  })

  it('caches a pass per tree, count and spec list; a failure is not cached', () => {
    const root = host()
    const statePath = path.join(root, '.git', 'state.json')
    let runs = 0
    const pw = (code: number) => () => {
      runs++
      return { code, stdout: 'out', stderr: 'err' }
    }
    const fail = finishE2eRepeatGate({ root, env: {}, statePath, loadFlaky: () => [], run: gateRun(root, SPEC, pw(1)) })
    expect(fail).toEqual({ status: 'block', repeats: 16, specs: [SPEC], detail: 'err\nout' })
    expect(fs.existsSync(statePath)).toBe(false)
    finishE2eRepeatGate({ root, env: {}, statePath, loadFlaky: () => [], run: gateRun(root, SPEC, pw(0)) })
    expect(runs).toBe(2)
    const cached = finishE2eRepeatGate({ root, env: {}, statePath, loadFlaky: () => [], run: gateRun(root, SPEC, pw(1)) })
    expect(cached).toMatchObject({ status: 'pass', detail: 'cached pass' })
    expect(runs).toBe(2)
    const other = finishE2eRepeatGate({ root, env: { E2E_PREPUSH_REPEATS: '20' }, statePath, loadFlaky: () => [], run: gateRun(root, SPEC, pw(0)) })
    expect(other.detail).toBe('')
    expect(runs).toBe(3)
  })

  it('skips without a spec change, without Playwright, or when turned off', () => {
    const root = host()
    const never = () => {
      throw new Error('playwright must not run')
    }
    const base = { root, env: {}, statePath: path.join(root, 's.json'), loadFlaky: () => [] }
    expect(finishE2eRepeatGate({ ...base, run: gateRun(root, 'src/a.ts\ne2e/fixtures/x.ts\n', never) })).toEqual({
      status: 'skip',
      repeats: 16,
      specs: [],
      detail: 'no added or changed e2e spec',
    })
    expect(finishE2eRepeatGate({ ...base, env: { E2E_PREPUSH_REPEATS: '0' }, run: gateRun(root, SPEC, never) }).detail).toBe(
      'E2E_PREPUSH_REPEATS=0',
    )
    fs.rmSync(path.join(root, 'playwright.config.ts'))
    expect(finishE2eRepeatGate({ ...base, run: gateRun(root, SPEC, never) }).detail).toBe('no Playwright config')
  })

  it('blocks when the diff cannot be read', () => {
    const root = host()
    const g = finishE2eRepeatGate({
      root,
      env: {},
      statePath: path.join(root, 's.json'),
      loadFlaky: () => [],
      run: () => ({ code: 128, stdout: '', stderr: 'bad revision\n' }),
    })
    expect(g).toEqual({
      status: 'block',
      repeats: 16,
      specs: [],
      detail: 'git diff origin/main...HEAD failed (exit 128): bad revision',
    })
  })

  it('reads E2E_PREPUSH_REPEATS strictly', () => {
    expect(resolvePrePushRepeats({})).toBe(16)
    expect(resolvePrePushRepeats({ E2E_PREPUSH_REPEATS: '' })).toBe(16)
    expect(resolvePrePushRepeats({ E2E_PREPUSH_REPEATS: '4' })).toBe(4)
    for (const bad of ['-1', '2.5', 'x'])
      expect(() => resolvePrePushRepeats({ E2E_PREPUSH_REPEATS: bad })).toThrow(/non-negative integer, got/)
  })

  it('failureTail ends with the reporter and drops the webServer build log', () => {
    const stdout = ['···F', ...Array.from({ length: 30 }, (_, i) => `line ${String(i)}`)].join('\n')
    const tail = failureTail({ stdout, stderr: '[WebServer] vite build\nError: boom\n[WebServer] x\n' })
    expect(tail.split('\n')).toHaveLength(25)
    expect(tail.endsWith('line 29')).toBe(true)
    expect(failureTail({ stdout: '  1 failed\n', stderr: '[WebServer] a\nError: boom\n\n' })).toBe('Error: boom\n  1 failed')
  })

  it('changedSpecs keeps literal e2e specs on disk, sorted and unique', () => {
    expect(
      changedSpecs('e2e/b.spec.ts\ne2e/a.spec.ts\na/e2e/c.spec.ts\ne2e/d.spec.tsx\ne2e/b.spec.ts\n', {
        exists: (p) => p !== 'e2e/none.spec.ts',
        flaky: ['./e2e/a.spec.ts'],
      }),
    ).toEqual(['e2e/b.spec.ts'])
  })
})
