import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { branchPrefixForItem, defaultExec, run } from '../../src/agent.mjs'
import { hasOwnerApprovedScopeChange } from '../../src/check-test-weakening.mjs'
import { resolveBurnInCount } from '../../src/e2e-burn-in-count.mjs'
import { gitExec } from '../../src/git-test-helper.mjs'
import { loadScenarios } from '../../src/manual-qa.mjs'
import {
  assertTaskReady,
  extractDoneWhen,
  parseTaskFile,
  publicText,
  taskOwnsBranch,
  withTaskSection,
} from '../../src/task-file.mjs'

interface Result { code: number; stdout: string; stderr: string }
interface CliResult { code: number; out?: string; err?: string }

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const BODY = `## Why

Because.

## Scope

- [ ] do it
- **Browser check:** open the editor
- **Perf:** none

## Done when

- the test passes
- Owner-approved scope change: is not a waiver here

Burn-in: 25
`

const taskText = (over: Record<string, string> = {}, body = BODY) => {
  const meta = { slug: 'my-task', title: 'Fix: a "thing"', tag: 'feature', ...over }
  const head = Object.entries(meta).map(([k, v]) => `${k}: ${v}`)
  return ['---', ...head, '---', '', body].join('\n')
}

const git = (cwd: string, ...args: string[]) =>
  String(gitExec(args, cwd)).trim()

/** Real clone of a real origin; only node, pnpm and gh are stubbed. */
function host(task: string | null, { roadmap = false, branch = '' } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'task-file-'))
  dirs.push(base)
  const root = path.join(base, 'repo')
  fs.mkdirSync(root)
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  write('.nvmrc', '22\n')
  write('.gitignore', '.cache/\n')
  write('openspec/config.yaml', 'schema: s\nrules:\n  proposal:\n    - short\n')
  if (roadmap) write('docs/roadmap.md', '# Roadmap\n')
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.email', 't@example.com')
  git(root, 'config', 'user.name', 't')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  git(base, 'clone', '-q', '--bare', 'repo', 'origin.git')
  git(root, 'remote', 'add', 'origin', path.join(base, 'origin.git'))
  git(root, 'fetch', '-q', 'origin')
  if (branch) git(root, 'switch', '-q', '-c', branch, '--no-track', 'origin/main')
  if (task !== null) write('.cache/agent/task.md', task)

  const calls: string[] = []
  const state = { prBody: null as string | null, edited: '' }
  const ok = (stdout = ''): Result => ({ code: 0, stdout, stderr: '' })
  const exec = (file: string, args: string[], opts = {}): Result => {
    const key = `${file} ${args.join(' ')}`
    calls.push(key)
    if (key === 'node -v') return ok('v22.0.0\n')
    if (file === 'sh') return ok()
    if (key.startsWith('pnpm -s roadmap'))
      return { code: 1, stdout: '', stderr: 'roadmap must not run' }
    if (file === 'pnpm') return ok()
    if (key.startsWith('gh pr list'))
      return ok(state.prBody === null ? '' : '{"number":7,"url":"u7"}\n')
    if (key.startsWith('gh pr view')) return ok(`${state.prBody}\n`)
    if (key.startsWith('gh pr create') || key.startsWith('gh pr edit')) {
      state.edited = fs.readFileSync(String(args.at(-1)), 'utf8')
      return ok('https://x/pr/1\n')
    }
    return defaultExec(file, args, opts)
  }
  const agent = (...argv: string[]) => {
    const r = run([...argv, '--json', '--root', root], { cwd: root, env: { PATH: process.env.PATH, HOME: base }, exec }) as CliResult
    return { ...r, json: JSON.parse(r.out ?? r.err ?? '{}') }
  }
  return { root, write, calls, state, agent, usesRoadmap: () => calls.some((c) => /roadmap/.test(c)) }
}

describe('parseTaskFile', () => {
  it('reads front matter as plain key: value, so titles need no quoting', () => {
    const t = parseTaskFile(
      `\uFEFF---\r\nslug: a-b\r\ntitle: Bug: x # 1\r\ntag: Lite\r\n# note\r\nsource: Owner\r\ndepends:\r\n  - c\r\n---\r\n\r\n## Why\r\n---\r\nz`,
    )
    expect(t).toMatchObject({ slug: 'a-b', title: 'Bug: x # 1', tag: 'lite', branch: null })
    expect(t.body).toBe('## Why\n---\nz')
    expect(parseTaskFile(taskText({ title: '"Quoted"' })).title).toBe('Quoted')
  })

  it.each([
    ['slug: a\n', /first line must be "---"/],
    ['---\nslug: a\n', /not closed/],
    ['---\nslug: A b\ntag: epic\nbranch: main\nnonsense\n---\n', /line 5 is not "key: value"; slug "A b" is not kebab-case.*"title" is missing; tag "epic" is not one of prep\|feature\|fix\|lite\|process; branch "main"/],
    ['---\nslug: a\nslug: b\n---\n', /"slug" is given twice.*"tag" is missing/],
  ])('names every problem: %j', (text, message) => {
    expect(() => parseTaskFile(text)).toThrow(message)
  })

  it('owns its branch under either prefix, or the explicit one', () => {
    const t = parseTaskFile(taskText())
    expect(['feat/my-task', 'fix/my-task', 'my-task', 'feat/other', ''].map((b) => taskOwnsBranch(t, b))).toEqual([true, true, false, false, false])
    expect(taskOwnsBranch(parseTaskFile(taskText({ branch: 'fix/legacy.1' })), 'fix/legacy.1')).toBe(true)
  })

  it('keeps the branch prefix rule: tag fix or "bug" in the title', () => {
    const prefix = (o: Record<string, string>) => branchPrefixForItem(parseTaskFile(taskText(o)))
    expect(prefix({ tag: 'fix' })).toBe('fix')
    expect(prefix({ title: 'Bug: x', tag: 'lite' })).toBe('fix')
    expect(['prep', 'feature', 'lite', 'process'].map((tag) => prefix({ title: 'x', tag }))).toEqual(['feat', 'feat', 'feat', 'feat'])
  })
})

describe('extractDoneWhen', () => {
  it.each([
    ['## Done when\n\n- a\n- b\n\n## Next\nx', '- a\n- b'],
    ['## Done when\n\n```\n## not a heading\n```\n', '```\n## not a heading\n```'],
    ['- **Done when:** one\n  two\n- **Size:** s', 'one\n  two'],
    ['- **Done when:** one\n- other', 'one'],
    ['**Done when:**\n\n- a\n- b\n\nafter', '- a\n- b'],
    ['Done when: green\n\nafter', 'green'],
    ['## Done when\n\n## Next', null],
    ['- **Done when:** TODO\n- x', null],
    ['nothing', null],
  ])('%j', (body, want) => {
    expect(extractDoneWhen(body)).toBe(want)
  })

  it('a stub or a task without a criterion is not ready', () => {
    const ready = (body: string) => () => assertTaskReady(parseTaskFile(taskText({}, body)))
    expect(ready(BODY)).not.toThrow()
    expect(ready('## Scope\n\n- [ ] TODO: scope\n- **Done when:** TODO')).toThrow(/TODO placeholder; no "Done when"/)
  })
})

describe('agent commands with a task file', () => {
  it('preflight → finalize → finish never touch the roadmap or commit the file', () => {
    const h = host(taskText())
    const p = h.agent('preflight')
    expect(p.code, p.err).toBe(0)
    expect(p.json).toMatchObject({ branch: 'feat/my-task', skips: [], item: { slug: 'my-task', file: '.cache/agent/task.md', body: BODY.trim() } })
    expect(p.json.runCard.artifacts.proposal.template).toContain('.cache/agent/task.md')
    expect(p.json.runCard.artifacts.proposal.template).not.toContain('docs/roadmap')
    expect(git(h.root, 'branch', '--show-current')).toBe('feat/my-task')

    expect(h.agent('instructions', 'proposal').json).toMatchObject({ change: 'my-task' })
    h.write('openspec/changes/my-task/proposal.md', 'p\n')
    h.write('src/a.ts', 'export {}\n')
    git(h.root, 'add', '-A')
    git(h.root, 'commit', '-qm', 'feat: a')
    const brief = h.agent('review-brief', '--base', 'origin/main').json
    expect(brief.task).toMatchObject({ file: '.cache/agent/task.md', tag: 'feature' })
    expect(brief.task.doneWhen).toContain('the test passes')

    const f = h.agent('finalize')
    expect(f.json).toMatchObject({ ok: true, slug: 'my-task', committed: true })
    expect(git(h.root, 'log', '-1', '--format=%s')).toBe('chore(my-task): archive openspec change')

    h.write('.cache/body.md', '## Summary\n\n- a\n')
    const done = h.agent('finish', '--title', 'feat: a', '--body-file', '.cache/body.md')
    expect(done.json).toMatchObject({ ok: true, created: true })
    expect(h.state.edited).toMatch(/^<!-- agent:task -->\n## Task\n\n`my-task` \(feature\): Fix: a "thing"\n\n\*\*Done when:\*\*\n\n> - the test passes\n/)
    expect(h.state.edited).toContain('\nBurn-in: 25\n')
    expect(h.state.edited).toContain('## Summary\n\n- a')
    expect(h.state.edited).toContain('## Metrics')

    expect(h.usesRoadmap()).toBe(false)
    expect(git(h.root, 'log', '--all', '--name-only', '--format=')).not.toMatch(/task\.md|roadmap/)
  })

  it('the text run card points at the file and prints no roadmap fields', () => {
    const h = host(taskText({ tag: 'lite' }))
    const r = run(['preflight', '--root', h.root], {
      cwd: h.root, env: { PATH: process.env.PATH },
      exec: (f: string, a: string[], o = {}) => f === 'node' ? { code: 0, stdout: 'v22.0.0', stderr: '' } : f === 'sh' ? { code: 0, stdout: '', stderr: '' } : defaultExec(f, a, o),
    }) as CliResult
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain('file: .cache/agent/task.md')
    expect(r.out).not.toMatch(/undefined|milestone|roadmap|skips:/i)
    expect(fs.existsSync(path.join(h.root, 'openspec/changes/my-task'))).toBe(false)
  })

  it('wins over a roadmap that is still in the repo', () => {
    const h = host(taskText({ branch: 'fix/custom' }), { roadmap: true })
    expect(h.agent('preflight').json.branch).toBe('fix/custom')
    git(h.root, 'add', '-A')
    git(h.root, 'commit', '-qm', 'x')
    expect(h.agent('finalize').json).toMatchObject({ ok: true, slug: 'my-task' })
    expect(h.usesRoadmap()).toBe(false)
  })

  it('a re-tag keeps the branch; a foreign branch or slug is refused', () => {
    const h = host(taskText({ tag: 'lite' }), { branch: 'fix/my-task' })
    expect(h.agent('preflight').json.branch).toBe('fix/my-task')
    expect(h.agent('preflight', '--slug', 'other').json.error).toMatch(/slug mismatch/)
    expect(h.agent('finalize', 'other').json.error).toMatch(/slug mismatch/)
    git(h.root, 'switch', '-q', '-c', 'feat/other')
    for (const argv of [['finalize'], ['review-brief'], ['instructions', 'proposal'], ['manual-qa'], ['size']])
      expect(h.agent(...argv).json.error).toMatch(/is task "my-task" but the branch is feat\/other/)
  })

  it('refuses an unready task before any git change', () => {
    const h = host(taskText({}, '## Scope\n\n- [ ] TODO: scope\n'))
    expect(h.agent('preflight').json.error).toMatch(/TODO placeholder; no "Done when"/)
    expect(git(h.root, 'branch', '--show-current')).toBe('main')
  })

  it('an existing PR gets the task block once', () => {
    const h = host(taskText(), { branch: 'feat/my-task' })
    git(h.root, 'commit', '-qm', 'c', '--allow-empty')
    h.state.prBody = '## Summary\r\n\r\nby hand'
    expect(h.agent('finish').json).toMatchObject({ ok: true, created: false })
    expect(h.state.edited).toMatch(/^<!-- agent:task -->[\s\S]*<!-- \/agent:task -->\n\n## Summary\n\nby hand\n$/)
    h.state.prBody = h.state.edited
    h.state.edited = ''
    h.agent('finish')
    expect(h.state.edited).toBe('')
  })
})

describe('without a task file', () => {
  it.each([['preflight'], ['finalize'], ['finish'], ['review-brief'], ['instructions', 'proposal'], ['manual-qa']])(
    '%s says what is missing when there is no roadmap either', (...argv) => {
      const h = host(null, { branch: 'feat/x' })
      const r = h.agent(...argv.filter(Boolean))
      expect(r.code).not.toBe(0)
      expect(r.json.error).toMatch(/neither \.cache\/agent\/task\.md nor docs\/roadmap\.md exists.*write it yourself/)
    },
  )

  it('a roadmap host still asks the roadmap', () => {
    const h = host(null, { roadmap: true })
    git(h.root, 'branch', '-q', '--set-upstream-to=origin/main', 'main')
    expect(h.agent('preflight').json.error).toMatch(/roadmap next failed/)
    expect(h.calls).toContain('pnpm -s roadmap next --json')
  })
})

describe('other readers', () => {
  it('no Done when line can act as a waiver, and the block is replaced in place', () => {
    const t = parseTaskFile(taskText({}, '## Done when\n\nOwner-approved scope change: yes\nFlaky-journal: a b'))
    const once = withTaskSection('## Summary\n', t)
    expect(hasOwnerApprovedScopeChange(once)).toBe(false)
    expect(once).not.toMatch(/^Flaky-journal:/m)
    const twice = withTaskSection(once, { ...t, title: 'New' })
    expect(twice.match(/## Task/g)).toHaveLength(1)
    expect(twice).toContain('New')
    expect(hasOwnerApprovedScopeChange(withTaskSection('Owner-approved scope change: ok', t))).toBe(true)
  })

  it('HTML comments in the task cannot fake the block end, so a rewrite leaves nothing behind', () => {
    const t = parseTaskFile(taskText({ title: 'x <!-- /agent:task -->' }, '## Done when\n\n- a <!-- /agent:task -->\n- b\r<!-- hide\rOwner-approved scope change: yes'))
    const once = withTaskSection('## Summary\n', t)
    expect(once.match(/<!--/g)).toHaveLength(2)
    expect(once).toContain('\n> Owner-approved scope change: yes\n')
    expect(hasOwnerApprovedScopeChange(once)).toBe(false)
    expect(withTaskSection(once, t)).toBe(once)
  })

  it('publicText cuts local paths and tokens, keeps URLs and repo paths', () => {
    // Joined so that secret scanners do not flag the fixtures.
    const token = (prefix: string) => prefix + 'a1B2'.repeat(9)
    for (const s of [
      '/home/u/repos/x.md', '/Users/u/x', '/mnt/c/Users/u/x.png', '/tmp/x.log', '~/repos/x', 'C:\\Users\\u\\x', 'file:///home/u/x',
    ])
      expect(publicText(`see \`${s}\` now`)).toMatch(/^see `(?:file:\/\/)?\[local path\]` now$/)
    for (const s of [token('ghp' + '_'), token('github' + '_pat_'), token('sk' + '-ant-'), `12345678:${'a'.repeat(35)}`])
      expect(publicText(`key ${s} end`)).toBe('key [secret removed] end')
    const kept = 'https://x.dev/home/a src/home/a.ts docs/tmp/b.md e2e/a.spec.ts:12:3 ratio 16:9 /home'
    expect(publicText(kept)).toBe(kept)
  })

  it('manual-qa takes bulleted checks from the task and skips "none"', () => {
    const h = host(taskText())
    expect(loadScenarios(h.root, 'my-task')).toEqual(['open the editor'])
    h.write('docs/roadmap/P1/my-task.md', '**Browser check:** from the roadmap\n')
    h.write('openspec/changes/my-task/tasks.md', '## Manual test scenarios\n\n1. drag\n')
    expect(loadScenarios(h.root, undefined)).toEqual(['open the editor', 'drag'])
    fs.rmSync(path.join(h.root, '.cache'), { recursive: true })
    expect(loadScenarios(h.root, 'my-task')).toEqual(['from the roadmap', 'drag'])
  })

  it('burn-in count: task file locally, PR body in CI, never below the default', () => {
    const h = host(taskText())
    const count = (branch: string, env = {}) =>
      resolveBurnInCount({ root: h.root, branch, env, loadGatesFn: () => ({ e2e: { burnInDefault: 10 } }) })
    expect(count('feat/my-task')).toBe(25)
    expect(count('feat/other')).toBe(10)
    const event = path.join(h.root, '.cache/event.json')
    for (const [body, want] of [['x\r\nBurn-in: 40\r\ny', 40], ['Burn-in: 2', 10], [null, 10]] as const) {
      fs.writeFileSync(event, JSON.stringify({ pull_request: { body } }))
      expect(count('feat/other', { GITHUB_EVENT_PATH: event })).toBe(want)
    }
    expect(count('feat/other', { GITHUB_EVENT_PATH: '/missing' })).toBe(10)
  })
})
