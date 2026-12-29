import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { run } from '../../src/agent.mjs'
import { gitExec } from '../../src/git-test-helper.mjs'
import {
  auditTests,
  extractTests,
  matchClose,
  onlyChecksConstant,
  renderFinding,
  ROW_LIMIT,
} from '../../src/test-audit.mjs'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const A = `import { expect, it } from 'vitest'
import { MAX, sum } from './sum'

it('adds two numbers', () => {
  // the plain case
  expect(sum(2, 3)).toBe(5)
  expect(sum(-1, 1)).toBe(0)
})

it('caps at sixteen', () => {
  expect(MAX).toBe(16)
})

it("a string with ) and } inside", () => expect(sum(1, 1)).toEqual(2))
`

const B = `import { expect, test } from 'vitest'
import { LIMITS, sum } from './sum'

test('sums two numbers', () => {
  expect(sum(2,3)).toBe(5)
  expect(sum(-1,1)).toBe(0)
})

test('keeps its limit', async () => { expect(LIMITS.TOP).not.toBe(null); expect('x').toBe('x') })

test('reads a constant through a call', () => {
  expect(MAX).toBe(sum(8, 8))
})

test('a constant beside real work', () => {
  const s = sum(1, 2)
  expect(MAX).toBe(16)
  expect(s).toBe(3)
})
`

describe('monthly test finding', () => {
  it('finds a test that repeats another word for word (comments and spacing aside) and tests that only check a constant', () => {
    const audit = auditTests([
      { file: 'src/a.test.ts', text: A },
      { file: 'src/b.test.ts', text: B },
    ])
    expect(audit.repeats).toEqual([
      {
        a: { file: 'src/b.test.ts', line: 4, title: 'sums two numbers' },
        b: { file: 'src/a.test.ts', line: 4, title: 'adds two numbers' },
      },
    ])
    expect(audit.constants).toEqual([
      { file: 'src/a.test.ts', line: 10, title: 'caps at sixteen', check: 'expect(MAX).toBe(16)' },
      {
        file: 'src/b.test.ts',
        line: 9,
        title: 'keeps its limit',
        check: "expect(LIMITS.TOP).not.toBe(null); expect('x').toBe('x')",
      },
    ])
  })

  it('a constant compared with a computed value, or beside real work, is not constant-only', () => {
    expect(onlyChecksConstant('() => { expect(MAX).toBe(sum(8, 8)) }')).toBe(false)
    expect(onlyChecksConstant('() => { const s = sum(1, 2); expect(MAX).toBe(16) }')).toBe(false)
    expect(onlyChecksConstant('() => { expect(sum(1, 2)).toBe(3) }')).toBe(false)
    expect(onlyChecksConstant('() => {}')).toBe(false)
    expect(onlyChecksConstant('() => expect(LIMIT).toBeGreaterThan(0)')).toBe(true)
  })

  it('extractTests skips strings, templates and comments when it finds the end of a test', () => {
    const t = extractTests(A)
    expect(t.map((x) => [x.title, x.line])).toEqual([
      ['adds two numbers', 4],
      ['caps at sixteen', 10],
      ['a string with ) and } inside', 14],
    ])
    const src = '(a, `)`, /* ) */ b) + rest'
    expect(matchClose(src, 0)).toBe(src.indexOf(' + rest'))
    expect(matchClose('(a', 0)).toBe(-1)
  })

  it('the finding says nothing is deleted and caps its rows', () => {
    const loc = (i: number) => ({ file: 'a.test.ts', line: i, title: `t|${i}` })
    const md = renderFinding(
      {
        repeats: Array.from({ length: ROW_LIMIT + 2 }, (_, i) => ({ a: loc(i), b: loc(0) })),
        constants: [{ ...loc(1), check: 'expect(MAX).toBe(16)' }],
      },
      { runUrl: 'https://ci/run/1' },
    )
    expect(md).toContain('# Monthly test finding')
    expect(md).toContain('Nothing was deleted')
    expect(md).toContain('Run: https://ci/run/1')
    expect(md).toContain(`## Repeats another test (${ROW_LIMIT + 2})`)
    expect(md).toContain('- … and 2 more')
    expect(md).toContain('- `a.test.ts:1` "t\\|1": `expect(MAX).toBe(16)`')
  })

  it('agent test-audit reads the repo\'s test files, writes the finding and deletes nothing', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'test-audit-'))
    dirs.push(d)
    gitExec(['init', '-q'], d)
    fs.mkdirSync(path.join(d, 'src'))
    fs.mkdirSync(path.join(d, 'src', 'fixtures'))
    fs.writeFileSync(path.join(d, 'src', 'a.test.ts'), A)
    fs.writeFileSync(path.join(d, 'src', 'b.test.ts'), B)
    fs.writeFileSync(path.join(d, 'src', 'fixtures', 'c.test.ts'), A)
    fs.writeFileSync(path.join(d, 'src', 'sum.ts'), 'export const MAX = 16\n')
    gitExec(['add', '-A'], d)
    const r = run(['test-audit', '--root', d, '--out', 'finding.md'], { cwd: d, env: {} } as never)
    expect(r.code, r.err).toBe(0)
    expect(r.out).toBe('findings: 3 (written to finding.md; nothing deleted)')
    expect(fs.readFileSync(path.join(d, 'finding.md'), 'utf8')).toContain('`src/b.test.ts:4` "sums two numbers" repeats `src/a.test.ts:4`')
    expect(fs.readFileSync(path.join(d, 'src', 'a.test.ts'), 'utf8')).toBe(A)
    expect(gitExec(['status', '--porcelain', '--', 'src'], d)).toMatch(/^A {2}src\/a\.test\.ts/)
  })
})
