/**
 * Finish-time old-code check: the tests a branch adds or changes run against
 * the product code of the merge base. A test that passes there guards
 * nothing the branch changed; for a `fix` item that stops the finish before
 * the push, for any other item the table is only shown in the PR body.
 *
 * How the old tree is made: a temporary detached worktree (outside the repo,
 * in the OS temp dir) at the merge base, the branch's test files laid over it
 * (`*.test.*`, `*.spec.*`, `*.test-helpers.*`, `e2e/**`, `test/**`,
 * `__tests__/**`, `__snapshots__/**`, `fixtures/**`), every other path left at
 * the merge base. `node_modules` (and the Playwright libs under `.local_dev`)
 * are symlinked from the checkout (or `OLD_CODE_DEPS_ROOT`), so nothing is
 * installed and the old tree runs on the installed dependencies. The worktree is
 * removed afterwards; the checkout itself is never touched.
 *
 * A test file that cannot load on the old code (it imports a module the
 * branch adds) counts as failing, with that reason. A test file marked
 * `old-code-guard: <one line of why>` guards existing behaviour: it is not
 * run and never stops the finish.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { excludeFlakyFromTargets, loadFlakySpecPaths } from './e2e-flaky-list.mjs'

export const OLD_CODE_STATE_FILE = 'agent-finish-old-code.json'
/** Bump when the rows of a run would read differently: an older cached pass is not reused. */
const STATE_VERSION = 4
export const OLD_CODE_HEADING = 'Tests on the old code'
export const GUARD_RE = /old-code-guard:[ \t]*([^\n]*)/

const UNIT_RE = /\.(test|spec)\.(c|m)?[jt]sx?$/
const E2E_RE = /^e2e\/.+\.spec\.ts$/
const TEST_DIR_RE =
  /(^|\/)(e2e|test|tests|__tests__|__snapshots__|fixtures)\//
const TEST_FILE_RE = /\.(test|spec|test-helpers)\.[^/]+$/
const CANNOT_LOAD_RE =
  /Cannot find module|Failed to load url|Failed to resolve import|does not provide an export named|is not exported/i
const WRAPPER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'with-playwright-env.mjs',
)

/** @typedef {{ test: string, fails: 'yes' | 'no' | '?', reason: string, guard?: boolean }} Row */
/** @typedef {(file: string, args: string[], opts?: { env?: NodeJS.ProcessEnv, cwd?: string }) => { code: number, stdout: string, stderr: string }} Run */

/** A path the old-code tree takes from the branch (a test or test support). */
export function isTestPath(rel) {
  return TEST_DIR_RE.test(rel) || TEST_FILE_RE.test(rel)
}

/** `fix` items (task tag, or a `fix/` branch without a task) are held to it. */
export function itemKind(task, branch) {
  if (task?.tag) return task.tag === 'fix' ? 'fix' : 'other'
  return /^fix\//.test(String(branch ?? '')) ? 'fix' : 'other'
}

/**
 * `git diff --name-status -M` lines → which tests run, which paths come
 * from the branch, whether product code changed.
 * @param {string} out
 * @param {{ flaky: string[] }} io
 */
export function planFromDiff(out, io) {
  const overlay = new Set()
  const remove = new Set()
  const unit = new Set()
  const e2e = new Set()
  let product = false
  for (const line of String(out).split('\n')) {
    const parts = line.split('\t').map((p) => p.trim())
    const status = parts[0]?.[0]
    if (!status || parts.length < 2) continue
    const from = parts[1]
    const to = parts[parts.length - 1]
    const touched = status === 'R' || status === 'C' ? [from, to] : [to]
    for (const p of touched) if (!isTestPath(p)) product = true
    if (status === 'R' && isTestPath(from)) remove.add(from)
    if (!isTestPath(to)) continue
    if (status === 'D') {
      remove.add(to)
      continue
    }
    overlay.add(to)
    remove.delete(to)
    if (E2E_RE.test(to)) e2e.add(to)
    else if (UNIT_RE.test(to) && !to.startsWith('e2e/')) unit.add(to)
  }
  return {
    product,
    overlay: [...overlay].sort(),
    remove: [...remove].sort(),
    unit: [...unit].sort(),
    e2e: excludeFlakyFromTargets([...e2e].sort(), io.flaky),
  }
}

/** The `old-code-guard:` why of a test file, `''` for a mark without one, or null. */
export function guardReason(text) {
  const m = GUARD_RE.exec(String(text))
  if (!m) return null
  return m[1].replace(/\*\/\s*$/, '').trim()
}

function firstLine(s) {
  return (
    String(s ?? '')
      .replace(/\u001b\[[0-9;]*m/g, '')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  )
}

const passReason = (n) =>
  n === 1 ? 'its 1 test passes on the old code' : `all ${n} tests pass on the old code`

/**
 * A test file that did not load. A missing module or export (the branch adds
 * it) counts as failing; any other load error proves nothing: no result.
 * @returns {Row}
 */
export function loadRow(test, message) {
  const msg = firstLine(message)
  // Vitest reports a worker that died (out of memory under the old code's
  // cost, a hang killed) as a failed file with no message and no test done.
  if (!msg)
    return { test, fails: 'yes', reason: 'the test run crashed on the old code before its tests finished (worker exit, e.g. out of memory)' }
  return CANNOT_LOAD_RE.test(msg)
    ? { test, fails: 'yes', reason: `cannot run on the old code: ${msg}` }
    : { test, fails: '?', reason: `no result: does not load on the old code: ${msg}` }
}

/**
 * Vitest `--reporter=json` → one row per asked file.
 * @param {any} report
 * @param {string[]} files repo-relative
 * @param {string[]} dirs the old-code worktree (as made and as resolved)
 * @returns {Row[]}
 */
export function unitRows(report, files, dirs) {
  const byFile = new Map()
  for (const r of report?.testResults ?? []) {
    for (const dir of dirs) {
      const rel = path.isAbsolute(r.name) ? path.relative(dir, r.name) : r.name
      byFile.set(rel.split(path.sep).join('/'), r)
    }
  }
  return files.map((test) => {
    const r = byFile.get(test)
    if (!r) return { test, fails: '?', reason: 'no result: vitest did not run it' }
    const all = r.assertionResults ?? []
    const failed = all.filter((a) => a.status === 'failed')
    if (r.status === 'failed' && failed.length === 0) {
      return loadRow(test, r.message)
    }
    if (failed.length > 0) {
      const f = failed[0]
      return {
        test,
        fails: 'yes',
        reason: `${failed.length} of ${all.length} fail: ${f.fullName ?? f.title}: ${firstLine(f.failureMessages?.[0])}`,
      }
    }
    const ran = all.filter((a) => a.status === 'passed').length
    if (ran === 0)
      return { test, fails: '?', reason: 'no test ran (all skipped or todo)' }
    return { test, fails: 'no', reason: passReason(ran) }
  })
}

/** Every spec of a Playwright JSON report, nested suites included. */
function walkSpecs(suites, out = []) {
  for (const s of suites ?? []) {
    for (const sp of s.specs ?? []) out.push(sp)
    walkSpecs(s.suites, out)
  }
  return out
}

/**
 * Playwright `--reporter=json` → one row per asked spec.
 * @param {any} report
 * @param {string[]} specs repo-relative `e2e/…`
 * @returns {Row[]}
 */
export function e2eRows(report, specs) {
  const match = (file, spec) =>
    !!file && (spec === file || spec.endsWith(`/${String(file).replace(/^\.\//, '')}`))
  const all = walkSpecs(report?.suites)
  const loose = (report?.errors ?? []).filter((e) => !e.location?.file)
  return specs.map((test) => {
    const loadErr = (report?.errors ?? []).find((e) =>
      String(e.location?.file ?? '')
        .split(path.sep)
        .join('/')
        .endsWith(`/${test}`),
    )
    if (loadErr) {
      return loadRow(test, loadErr.message)
    }
    const mine = all.filter((sp) => match(sp.file, test))
    const tests = mine.flatMap((sp) =>
      (sp.tests ?? []).map((t) => ({ title: sp.title, t })),
    )
    const failed = tests.filter(
      ({ t }) => t.status === 'unexpected' || t.status === 'flaky',
    )
    if (failed.length > 0) {
      const { title, t } = failed[0]
      const err = (t.results ?? []).find((x) => x.error)?.error?.message
      return {
        test,
        fails: 'yes',
        reason: `${failed.length} of ${tests.length} fail: ${title}: ${firstLine(err)}`,
      }
    }
    const ran = tests.filter(({ t }) => t.status === 'expected').length
    if (ran === 0) {
      const why = loose.length ? firstLine(loose[0].message) : 'no test ran'
      return { test, fails: '?', reason: `no result: ${why}` }
    }
    return { test, fails: 'no', reason: passReason(ran) }
  })
}

/** Rows that leave a fix uncaught: passes on the old code, or no result. */
export function uncaught(rows) {
  return rows.filter((r) => !r.guard && r.fails !== 'yes')
}

function cell(s) {
  const one = String(s).replace(/\s+/g, ' ').replaceAll('|', '\\|').trim()
  return one.length > 160 ? `${one.slice(0, 157)}...` : one
}

/**
 * The PR-body section.
 * @param {{ status: string, kind: string, base?: string, rows: Row[], detail: string, seconds: number, cached?: boolean }} g
 */
export function renderOldCodeSection(g) {
  const lines = [`## ${OLD_CODE_HEADING}`, '']
  const time = g.cached
    ? `Time: cached (the run took ${g.seconds} s).`
    : `Time: ${g.seconds} s.`
  const rule =
    g.kind === 'fix'
      ? 'fix item: a test that does not fail there stops the finish'
      : 'shown only (not a fix item)'
  if (g.status === 'skip' || g.rows.length === 0) {
    lines.push(`Not run: ${g.detail}. ${time}`)
    return `${lines.join('\n')}\n`
  }
  lines.push(
    `The tests this branch adds or changes, run on the product code of the merge base${g.base ? ` \`${g.base.slice(0, 12)}\`` : ''} (${rule}). ${time}`,
    '',
    '| Test | Fails on the old code | Reason |',
    '| --- | --- | --- |',
    ...g.rows.map(
      (r) =>
        `| \`${r.test}\` | ${r.guard ? 'no (guard)' : r.fails} | ${cell(r.reason)} |`,
    ),
  )
  return `${lines.join('\n')}\n`
}

/** Put the section into a PR body: replace it, else before `## Metrics`, else at the end. */
export function withOldCodeSection(body, section) {
  const text = String(body).replace(/\s+$/, '')
  const block = section.trimEnd()
  const re = new RegExp(
    `^## ${OLD_CODE_HEADING}\\b[\\s\\S]*?(?=^## |(?![\\s\\S]))`,
    'm',
  )
  if (re.test(text)) return `${text.replace(re, `${block}\n\n`).replace(/\s+$/, '')}\n`
  const metrics = /^## Metrics\b/m
  if (metrics.test(text))
    return `${text.replace(metrics, `${block}\n\n## Metrics`)}\n`
  return `${text}\n\n${block}\n`
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** The line of a failed run that says why: the first error line, else the last line. */
export function whyLine(r) {
  const lines = `${r.stderr ?? ''}\n${r.stdout ?? ''}`
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[WebServer]'))
  return lines.find((l) => /\b\w*Error\b|^error:/i.test(l)) ?? lines.at(-1) ?? ''
}

function tail(r, n = 12) {
  return `${r.stderr ?? ''}\n${r.stdout ?? ''}`
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('[WebServer]'))
    .slice(-n)
    .join('\n')
}

/** Symlink what the old tree needs but git does not hold. */
function linkUntracked(root, dir) {
  const link = (rel) => {
    const src = path.join(root, rel)
    const dst = path.join(dir, rel)
    if (!fs.existsSync(src) || fs.existsSync(dst)) return
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.symlinkSync(fs.realpathSync(src), dst)
  }
  link('node_modules')
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
      link(path.join(e.name, 'node_modules'))
  }
  link(path.join('.local_dev', 'playwright-libs'))
}

/**
 * Make the old tree, run the tests, remove the tree.
 * @param {{ root: string, run: Run, env: NodeJS.ProcessEnv, base: string, head: string, plan: ReturnType<typeof planFromDiff>, tmpDir?: string }} o
 * @returns {{ rows: Row[], detail: string }}
 */
function runOnOldCode(o) {
  const { root, run, env, base, head, plan } = o
  const dir = fs.mkdtempSync(path.join(o.tmpDir ?? os.tmpdir(), 'agent-old-code-'))
  const git = (args) => run('git', ['-C', root, ...args])
  const add = git(['worktree', 'add', '--detach', dir, base])
  if (add.code !== 0) {
    fs.rmSync(dir, { recursive: true, force: true })
    return { rows: [], detail: `git worktree add failed: ${tail(add, 4)}` }
  }
  /** Lay the branch's version of `paths` over the old tree; drop `gone`. */
  const overlay = (paths, gone) => {
    for (let i = 0; i < paths.length; i += 200) {
      const r = run('git', ['-C', dir, 'checkout', head, '--', ...paths.slice(i, i + 200)])
      if (r.code !== 0) return `git checkout of the branch's tests failed: ${tail(r, 4)}`
    }
    for (const rel of gone) fs.rmSync(path.join(dir, rel), { force: true })
    return ''
  }
  try {
    // OLD_CODE_DEPS_ROOT: a checkout installed at another lockfile (a merged
    // fix of an older month); by default the dependencies installed here.
    linkUntracked(env.OLD_CODE_DEPS_ROOT || root, dir)
    const rows = []
    if (plan.unit.length) {
      const bad = overlay(plan.overlay, plan.remove)
      if (bad) return { rows: [], detail: bad }
      rows.push(...runUnit({ dir, run, env, files: plan.unit }))
    }
    if (plan.e2e.length) {
      // The old app is built from this tree (a host build may typecheck every
      // test): only the e2e side of the branch goes over it, unit tests stay old.
      const reset = run('git', ['-C', dir, 'reset', '-q', '--hard', base])
      if (reset.code !== 0) return { rows: [], detail: `git reset of the old tree failed: ${tail(reset, 4)}` }
      const e2eSide = (p) => p.startsWith('e2e/')
      const bad = overlay(plan.overlay.filter(e2eSide), plan.remove.filter(e2eSide))
      if (bad) return { rows: [], detail: bad }
      rows.push(...runE2e({ dir, run, env, specs: plan.e2e }))
    }
    return { rows, detail: '' }
  } finally {
    git(['worktree', 'remove', '--force', dir])
    fs.rmSync(dir, { recursive: true, force: true })
    git(['worktree', 'prune'])
  }
}

function runUnit({ dir, run, env, files }) {
  const bin = path.join(dir, 'node_modules', 'vitest', 'vitest.mjs')
  if (!fs.existsSync(bin))
    return files.map((test) => ({ test, fails: '?', reason: 'no result: vitest is not installed' }))
  const out = path.join(dir, '.old-code-vitest.json')
  const r = run(
    process.execPath,
    [bin, 'run', '--reporter=json', `--outputFile=${out}`, '--passWithNoTests', ...files],
    { cwd: dir, env: { ...env, CI: '1' } },
  )
  const report = readJson(out)
  if (!report)
    return files.map((test) => ({ test, fails: '?', reason: `no result: vitest wrote no report (exit ${r.code}): ${whyLine(r)}` }))
  return unitRows(report, files, [dir, fs.realpathSync(dir)])
}

/** A port of its own for the old tree's webServer (never the checkout's). */
export function oldCodePort(dir) {
  let h = 0
  for (const ch of path.basename(dir)) h = (h * 31 + ch.charCodeAt(0)) % 20000
  return String(20000 + h)
}

function runE2e({ dir, run, env, specs }) {
  const out = path.join(dir, '.old-code-playwright.json')
  const port = oldCodePort(dir)
  // The old tree's own Playwright CLI: no PATH lookup of `playwright`.
  const cli = path.join(dir, 'node_modules', '@playwright', 'test', 'cli.js')
  const pw = fs.existsSync(cli) ? [process.execPath, cli] : ['playwright']
  const r = run(
    process.execPath,
    [WRAPPER, ...pw, 'test', '--project=chromium', '--workers=1', '--retries=0', '--reporter=json', ...specs],
    {
      cwd: dir,
      env: { ...env, E2E_LANE: 'functional', E2E_PORT: port, PLAYWRIGHT_JSON_OUTPUT_FILE: out },
    },
  )
  const report = readJson(out)
  if (!report)
    return specs.map((test) => ({ test, fails: '?', reason: `no result: playwright wrote no report (exit ${r.code}): ${whyLine(r)}` }))
  return e2eRows(report, specs)
}

/**
 * @param {{
 *   root: string,
 *   env: NodeJS.ProcessEnv,
 *   run: Run,
 *   statePath: string,
 *   kind: 'fix' | 'other',
 *   base?: string,
 *   head?: string,
 *   loadFlaky?: (root: string) => string[],
 *   now?: () => number,
 *   tmpDir?: string,
 * }} deps
 * @returns {{ status: 'skip' | 'pass' | 'block', kind: string, base: string, rows: Row[], detail: string, seconds: number, cached: boolean }}
 */
export function finishOldCodeGate(deps) {
  const { root, env, run, kind } = deps
  const now = deps.now ?? Date.now
  const started = now()
  const secs = () => Math.round((now() - started) / 1000)
  const result = (status, extra) => ({ status, kind, base: '', rows: [], detail: '', seconds: secs(), cached: false, ...extra })
  // The check could not run: a fix cannot show its test catches it, so it stops; others go on.
  const broken = (extra) => result(kind === 'fix' ? 'block' : 'skip', extra)
  if (env.OLD_CODE_CHECK === '0') return result('skip', { detail: 'turned off (OLD_CODE_CHECK=0)' })

  const head = deps.head ?? 'HEAD'
  let base = deps.base
  if (!base) {
    const mb = run('git', ['merge-base', 'origin/main', head])
    if (mb.code !== 0)
      return broken({ detail: `git merge-base origin/main ${head} failed (exit ${mb.code}): ${tail(mb, 2)}` })
    base = mb.stdout.trim()
  }
  const diff = run('git', ['diff', '--name-status', '-M', base, head])
  if (diff.code !== 0)
    return broken({ base, detail: `git diff ${base} ${head} failed (exit ${diff.code}): ${tail(diff, 2)}` })
  const loadFlaky =
    deps.loadFlaky ??
    ((r) => {
      try {
        return loadFlakySpecPaths({ root: r })
      } catch {
        return []
      }
    })
  const plan = planFromDiff(diff.stdout, { flaky: loadFlaky(root) })
  const tests = [...plan.unit, ...plan.e2e]
  if (!plan.product) return result('skip', { base, detail: 'the branch changes no product code' })
  if (tests.length === 0) return result('skip', { base, detail: 'no added or changed test' })

  const guards = []
  const toRun = { unit: [], e2e: [] }
  for (const t of tests) {
    const why = guardReason(run('git', ['show', `${head}:${t}`]).stdout)
    if (why) guards.push({ test: t, fails: 'no', reason: `guard of existing behaviour: ${why}`, guard: true })
    else if (why === '') guards.push({ test: t, fails: '?', reason: 'old-code-guard mark without one line of why' })
    else (plan.e2e.includes(t) ? toRun.e2e : toRun.unit).push(t)
  }

  const baseSha = run('git', ['rev-parse', base]).stdout.trim()
  // A sha, never `HEAD`: inside the old worktree `HEAD` is the merge base.
  const headSha = run('git', ['rev-parse', `${head}^{commit}`]).stdout.trim()
  const headTree = run('git', ['rev-parse', `${head}^{tree}`]).stdout.trim()
  if (!baseSha || !headSha) return broken({ detail: `cannot resolve ${base} / ${head}` })
  const key = `v${STATE_VERSION}|${baseSha}|${headTree}|${env.OLD_CODE_DEPS_ROOT ?? ''}|${tests.join(',')}`
  const state = readJson(deps.statePath) ?? {}
  let rows
  let cached = false
  let seconds
  if (headTree && state.key === key && Array.isArray(state.rows)) {
    rows = state.rows
    cached = true
    seconds = Number(state.seconds ?? 0)
  } else {
    const ran =
      toRun.unit.length || toRun.e2e.length
        ? runOnOldCode({ root, run, env, base: baseSha, head: headSha, plan: { ...plan, ...toRun }, tmpDir: deps.tmpDir })
        : { rows: [], detail: '' }
    if (ran.detail) return broken({ base: baseSha, detail: ran.detail })
    rows = [...ran.rows, ...guards].sort((a, b) => a.test.localeCompare(b.test))
    seconds = secs()
    // A row without a result says more about the machine than the test: run it again next time.
    if (rows.every((r) => r.fails !== '?')) {
      fs.mkdirSync(path.dirname(deps.statePath), { recursive: true })
      fs.writeFileSync(deps.statePath, `${JSON.stringify({ key, rows, seconds })}\n`)
    }
  }
  const miss = uncaught(rows)
  const status = kind === 'fix' && miss.length > 0 ? 'block' : 'pass'
  const detail = miss.length
    ? miss.map((r) => `${r.test}: ${r.reason}`).join('\n')
    : ''
  return { status, kind, base: baseSha, rows, detail, seconds, cached }
}
