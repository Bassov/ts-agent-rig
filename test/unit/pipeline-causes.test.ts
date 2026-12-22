import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertDeltaSpecsSynced, parseTouchSetPaths, run } from '../../src/agent.mjs'
import { compareGateTrees } from '../../src/check-gate-ratchet.mjs'
import { compareTestWeakening } from '../../src/check-test-weakening.mjs'
import { ARTIFACT_TEMPLATES, ensureOpenSpecChange } from '../../src/openspec-native.mjs'

type Files = Record<string, string>
interface Violation { ruleId: string; message: string }

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function tree(files: Files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-'))
  dirs.push(root)
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  return root
}

describe('renamed tests (ratchet-test-rename-deleted)', () => {
  const text = `import { a } from './old/a'\nvi.mock('../b')\nit('works', () => expect(a('./x')).toBe(1))\n`
  const deleted = (base: Files, head: Files) => {
    const out: string[] = []
    compareTestWeakening(base, head, (ruleId: string, message: string) => out.push(`${ruleId} ${message}`))
    return out.filter((m) => m.startsWith('test-file-deleted'))
  }

  it('a pure rename or move passes', () => {
    expect(deleted({ 'src/a.test.ts': text }, { 'src/b.test.ts': text })).toEqual([])
    const moved = text.replace('./old/a', '../../a').replace('../b', '../../b')
    expect(deleted({ 'src/a.test.ts': text }, { 'src/x/a.test.ts': moved })).toEqual([])
  })

  it.each<[string, Files]>([
    ['dropped assertion', { 'src/b.test.ts': text.replace('.toBe(1)', '') }],
    ['relative string outside an import', { 'src/b.test.ts': text.replace('./x', './y') }],
    ['another runner', { 'scripts/b.test.ts': text }],
    ['not a test path', { 'src/b.ts': text }],
    ['no new file', {}],
  ])('still a deletion: %s', (_name, head) => {
    expect(deleted({ 'src/a.test.ts': text }, head)).toHaveLength(1)
  })

  it('one new file stands for one deleted file; an old twin for none', () => {
    const base = { 'src/a.test.ts': text, 'src/b.test.ts': text }
    expect(deleted(base, { 'src/c.test.ts': text })).toHaveLength(1)
    expect(deleted(base, { 'src/b.test.ts': text })).toHaveLength(1)
    expect(deleted({ 'src/a.test.ts': '' }, { 'src/b.test.ts': '' })).toHaveLength(1)
  })
})

describe('Owner-approved line and test-file-deleted', () => {
  it('waives the deletion, not a skip added next to it', () => {
    const check = (head: Files, prBody: string) =>
      (compareGateTrees({ 'e2e/a.spec.ts': `test('a', f)`, 'e2e/b.spec.ts': `test('b', f)` }, head, { prBody }) as { violations: Violation[] }).violations.map((v) => v.ruleId)
    const line = 'Owner-approved scope change: old interface removed'
    expect(check({ 'e2e/b.spec.ts': `test('b', f)` }, 'no approval')).toEqual(['test-file-deleted'])
    expect(check({ 'e2e/b.spec.ts': `test('b', f)` }, line)).toEqual([])
    expect(check({ 'e2e/b.spec.ts': `test.skip('b', f)` }, line)).toEqual(['test-skip-added'])
  })
})

describe('delta sync (finalize-no-delta-sync)', () => {
  const spec = (body: string) => `### Requirement: Print\n${body}\n\n#### Scenario: one\n- **WHEN** x\n`
  const files = (main: string) => ({
    'openspec/changes/d/specs/cap/spec.md': `## MODIFIED Requirements\n\n${spec('The system SHALL print twice.')}`,
    'openspec/specs/cap/spec.md': `# cap\n\n## Requirements\n\n${main}\n### Requirement: Print more\nx\n`,
  })
  const main = 'openspec/specs/cap/spec.md'

  it('refuses a MODIFIED requirement whose main spec was never touched', () => {
    const root = tree(files(spec('The system SHALL print.')))
    expect(() => assertDeltaSpecsSynced(root, 'd', [])).toThrow(/still has the old text of Requirement: Print/)
    // Own wording in a spec the branch edited, or no diff to judge by, passes.
    expect(assertDeltaSpecsSynced(root, 'd', [main]).ok).toBe(true)
    expect(assertDeltaSpecsSynced(root, 'd').ok).toBe(true)
  })

  it('passes a synced text and does not take "Print more" for "Print"', () => {
    expect(assertDeltaSpecsSynced(tree(files(spec('The system SHALL\nprint twice.'))), 'd', []).ok).toBe(true)
    expect(() => assertDeltaSpecsSynced(tree(files('')), 'd', [main])).toThrow(/missing Requirement: Print$/m)
  })
})

describe('touch-set (touchset-table)', () => {
  it('reads table rows and bullets under the Touch-set heading', () => {
    expect(
      parseTouchSetPaths(
        '## Decisions\n- `src/no.ts` first\n| `t/any.ts` | x |\n## Touch-set & Test Plan\n- `src/a.ts`: why\n- **Files:** `src/b.ts`, `README.md`\n- Reuse: `src/c.ts`\n- `useThing()` stays\n- `src/a.ts`\n### Notes\n- `src/d.ts`\n',
      ),
    ).toEqual(['t/any.ts', 'src/a.ts', 'src/b.ts', 'README.md'])
  })

  it('the design template shows the table and adds no path itself', () => {
    expect(ARTIFACT_TEMPLATES.design).toContain('| File | Why |')
    expect(parseTouchSetPaths(ARTIFACT_TEMPLATES.design)).toEqual([])
  })
})

describe('re-tag to lite (retag-needs-index-line)', () => {
  const finalize = (tag: string, source: 'task' | 'roadmap', { tracked = '', extra = false } = {}) => {
    const root = tree({
      '.nvmrc': '22\n',
      'docs/roadmap.md': '# R\n',
      ...(source === 'task'
        ? { '.cache/agent/task.md': `---\nslug: t\ntitle: x\ntag: ${tag}\n---\n` }
        : { 'docs/roadmap/P1/t.md': `# t\n\nTag: ${tag}\n` }),
    })
    const stub = ensureOpenSpecChange(root, 't') as string
    if (extra) fs.writeFileSync(path.join(stub, 'proposal.md'), 'p')
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
    const exec = (file: string, args: string[]) => {
      const key = `${file} ${args.join(' ')}`
      if (key === 'node -v') return ok('v22.0.0')
      if (key.startsWith('git status')) return ok(fs.existsSync(stub) ? '?? openspec/changes/t/\n' : '')
      if (key.startsWith('git ls-files')) return ok(tracked)
      if (key.startsWith('git rev-parse --git-path')) return ok(path.join(root, '.git', String(args.at(-1))))
      return ok()
    }
    const r = run(['finalize', 't', '--root', root], { cwd: root, env: {}, exec }) as { code: number; err?: string }
    return { code: r.code, err: r.err ?? '', kept: fs.existsSync(stub) }
  }

  it('drops the untouched stub in both modes', () => {
    expect(finalize('lite', 'task')).toEqual({ code: 0, err: '', kept: false })
    expect(finalize('lite', 'roadmap')).toEqual({ code: 0, err: '', kept: false })
  })

  it('keeps a change with content, a tracked stub and a full-track task', () => {
    for (const r of [
      finalize('lite', 'task', { extra: true }),
      finalize('lite', 'task', { tracked: 'openspec/changes/t/.openspec.yaml\n' }),
      finalize('feature', 'task'),
    ]) {
      expect(r).toMatchObject({ code: 1, kept: true })
      expect(r.err).toMatch(/not clean/)
    }
  })
})
