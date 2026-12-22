import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  compareGateTrees,
  listTree,
  readTreeFromGitRef,
} from '../../src/check-gate-ratchet.mjs'
import { stripGitKeys } from '../../src/strip-git-env.mjs'

const SPEC = 'e2e/a.spec.ts'
const LINE = `Flaky-journal: ${SPEC} https://github.com/o/r/actions/runs/1`
const gates = (flakySpecs: string[]) =>
  JSON.stringify({ e2e: { burnInDefault: 10, flakySpecs } })

let repo: string

const git = (args: string[], input?: string) => {
  const r = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    input,
    env: stripGitKeys({ ...process.env }),
  })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout.trim()
}
const write = (files: Record<string, string | Buffer>) => {
  for (const [p, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true })
    fs.writeFileSync(path.join(repo, p), text)
  }
}
/** Commits the index; `add: false` keeps what was put there by hand. */
const commit = (add = true) => {
  if (add) git(['add', '-A'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'])
  return git(['rev-parse', 'HEAD'])
}
const compare = (base: string, head: string, prBody = LINE) =>
  compareGateTrees(readTreeFromGitRef(repo, base), readTreeFromGitRef(repo, head), {
    prBody,
    repo: 'o/r',
    baseEntries: listTree(repo, base),
    headEntries: listTree(repo, head),
  }).violations.map((v: { message: string }) => v.message)

const quarantine = { 'quality/gates.json': gates([SPEC]), 'e2e/flaky.json': `["${SPEC}"]\n` }
let base: string

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-tree-'))
  git(['init', '-q', '-b', 'main'])
  git(['config', 'core.hooksPath', '/dev/null'])
  write({ 'quality/gates.json': gates([]), 'e2e/flaky.json': '[]\n', 'bin.dat': Buffer.from([0xff, 0xfe]), 'run.sh': 'x\n' })
  base = commit()
})
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }))

describe('readTreeFromGitRef', () => {
  it('keeps odd names and contents apart', () => {
    const files = {
      'a empty.txt': '',
      'b.txt': 'deadbeef blob 3\nno newline at the end',
      'e2e/ю "q".spec.ts': 'щ — 🙂\n\n',
      ' lead missing': 'crlf\r\n',
      'z.txt': 'last\n',
    }
    write(files)
    const head = commit()
    expect(readTreeFromGitRef(repo, head)).toMatchObject(files)
    expect(readTreeFromGitRef(repo, head, ['b.txt', 'nope', 'z.txt'])).toEqual({
      'b.txt': files['b.txt'],
      'z.txt': files['z.txt'],
    })
  })

  it('throws on an object it cannot read', () => {
    const oid = git(['rev-parse', `${base}:run.sh`])
    fs.rmSync(path.join(repo, '.git/objects', oid.slice(0, 2), oid.slice(2)), { force: true })
    expect(() => readTreeFromGitRef(repo, base)).toThrow(/cannot read .*run\.sh/)
  })
})

describe('a quarantine PR changes nothing else', () => {
  it('passes with the exact mirror', () => {
    write(quarantine)
    expect(compare(base, commit())).toEqual([])
  })

  it.each([
    ['a non-ASCII name', () => write({ 'e2e/ю.spec.ts': 'x' }), 'e2e/ю.spec.ts'],
    ['bytes that decode alike', () => write({ 'bin.dat': Buffer.from([0xfd, 0xfc]) }), 'bin.dat'],
    ['a mode', () => fs.chmodSync(path.join(repo, 'run.sh'), 0o755), 'run.sh'],
  ])('refuses %s', (_name, change, file) => {
    write(quarantine)
    change()
    expect(compare(base, commit()).join('\n')).toContain(`also changes ${file}`)
  })

  it('refuses a submodule', () => {
    write(quarantine)
    git(['add', '-A'])
    git(['update-index', '--add', '--cacheinfo', `160000,${base},sm`])
    expect(compare(base, commit(false)).join('\n')).toContain('also changes sm')
  })
})

describe('nothing hides from the comparison', () => {
  it('fails a source replaced by a symlink; an old symlink may stay', () => {
    fs.symlinkSync('run.sh', path.join(repo, 'link.ts'))
    const head = commit()
    expect(compare(base, head, '')).toEqual(['new symlink, its target is not checked: link.ts'])
    write({ 'more.txt': 'x' })
    expect(compare(head, commit(), '')).toEqual([])
  })

  it('reads the whole tree from a subdirectory', () => {
    write({ 'lib/x.txt': 'x' })
    const head = commit()
    expect(Object.keys(listTree(path.join(repo, 'lib'), head))).toContain('quality/gates.json')
  })

  it('refuses a file name that is not UTF-8', () => {
    const oid = git(['hash-object', '-w', '--stdin'], 'x')
    const line = Buffer.concat([Buffer.from(`100644 ${oid}\te2e/`), Buffer.from([0xfe]), Buffer.from('.spec.ts\0')])
    const r = spawnSync('git', ['update-index', '-z', '--index-info'], { cwd: repo, input: line, env: stripGitKeys({ ...process.env }) })
    expect(r.status).toBe(0)
    const head = commit(false)
    expect(() => listTree(repo, head)).toThrow(/not UTF-8/)
  })
})

describe('gate files are regular files', () => {
  it.each(['quality/gates.json', 'e2e/flaky.json'])('fails %s as a symlink', (file) => {
    // The link text itself is the strong JSON; the tools would follow the link.
    const text = file === 'e2e/flaky.json' ? '[]' : gates([])
    const oid = git(['hash-object', '-w', '--stdin'], text)
    git(['update-index', '--cacheinfo', `120000,${oid},${file}`])
    expect(compare(base, commit(false), '')).toContain(
      `gate file is not a regular file on head: ${file}`,
    )
  })
})
