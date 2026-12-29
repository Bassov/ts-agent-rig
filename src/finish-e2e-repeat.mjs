/**
 * Finish-time e2e repeat gate: before `agent finish` pushes, the e2e specs the
 * branch adds or changes run E2E_PREPUSH_REPEATS times on the built app (the
 * host's Playwright webServer builds and previews it), functional lane only:
 * frame-budget gates measure the machine, not the spec, and never decide
 * flakiness. One failed repeat stops the finish before the push.
 *
 * The count is measured, not guessed (photobooks main, 2026-12-02..12-29: 13
 * proven flakes, each about 1 in 160 runs). A repeat count that costs minutes
 * cannot catch those; it catches the bad flakes a branch brings in: 16 repeats
 * miss a 1-in-4 flake with 1 % chance, about 5 min for a median spec.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { excludeFlakyFromTargets, loadFlakySpecPaths } from './e2e-flaky-list.mjs'

export const E2E_PREPUSH_REPEATS = 16
export const E2E_REPEAT_STATE_FILE = 'agent-finish-e2e-repeat.json'

const SPEC_RE = /^e2e\/.+\.spec\.ts$/
const PLAYWRIGHT_CONFIGS = [
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.js',
  'playwright.config.mjs',
]
const WRAPPER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'with-playwright-env.mjs',
)

/**
 * `E2E_PREPUSH_REPEATS` overrides the measured count; `0` turns the gate off.
 * @param {NodeJS.ProcessEnv} env
 * @returns {number}
 */
export function resolvePrePushRepeats(env) {
  const raw = env.E2E_PREPUSH_REPEATS
  if (raw === undefined || raw === '') return E2E_PREPUSH_REPEATS
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(
      `E2E_PREPUSH_REPEATS must be a non-negative integer, got ${String(raw)}`,
    )
  }
  return n
}

/**
 * Specs the branch adds or changes (renames included), still on disk, not
 * quarantined in `e2e.flakySpecs`.
 * @param {string} diffOut `git diff --name-only --diff-filter=ACMR` output
 * @param {{ exists: (rel: string) => boolean, flaky: string[] }} io
 * @returns {string[]}
 */
export function changedSpecs(diffOut, io) {
  const specs = [
    ...new Set(
      String(diffOut)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => SPEC_RE.test(l) && io.exists(l)),
    ),
  ].sort()
  return excludeFlakyFromTargets(specs, io.flaky)
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

/**
 * @param {{
 *   root: string,
 *   env: NodeJS.ProcessEnv,
 *   run: (file: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => { code: number, stdout: string, stderr: string },
 *   statePath: string,
 *   loadFlaky?: (root: string) => string[],
 * }} deps
 * @returns {{ status: 'skip' | 'pass' | 'block', repeats: number, specs: string[], detail: string }}
 */
export function finishE2eRepeatGate(deps) {
  const { root, env, run, statePath } = deps
  const repeats = resolvePrePushRepeats(env)
  const none = (detail) => ({ status: 'skip', repeats, specs: [], detail })
  if (repeats === 0) return none('E2E_PREPUSH_REPEATS=0')
  if (!PLAYWRIGHT_CONFIGS.some((f) => fs.existsSync(path.join(root, f))))
    return none('no Playwright config')

  const diff = run('git', [
    'diff',
    '--name-only',
    '--diff-filter=ACMR',
    'origin/main...HEAD',
  ])
  if (diff.code !== 0) {
    return {
      status: 'block',
      repeats,
      specs: [],
      detail: `git diff origin/main...HEAD failed (exit ${diff.code}): ${diff.stderr.trim()}`,
    }
  }
  const loadFlaky =
    deps.loadFlaky ??
    ((r) => {
      try {
        return loadFlakySpecPaths({ root: r })
      } catch {
        return []
      }
    })
  const specs = changedSpecs(diff.stdout, {
    exists: (rel) => fs.existsSync(path.join(root, rel)),
    flaky: loadFlaky(root),
  })
  if (specs.length === 0) return none('no added or changed e2e spec')

  const tree = run('git', ['rev-parse', 'HEAD^{tree}']).stdout.trim()
  const key = `${tree}|${String(repeats)}|${specs.join(',')}`
  const state = readState(statePath)
  if (tree && state.passKey === key)
    return { status: 'pass', repeats, specs, detail: 'cached pass' }

  const r = run(
    process.execPath,
    [
      WRAPPER,
      'playwright',
      'test',
      '--project=chromium',
      '--workers=1',
      `--repeat-each=${String(repeats)}`,
      '--max-failures=1',
      '--reporter=dot',
      ...specs,
    ],
    { env: { ...env, E2E_LANE: 'functional' } },
  )
  if (r.code === 0) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    fs.writeFileSync(statePath, `${JSON.stringify({ passKey: key })}\n`)
    return { status: 'pass', repeats, specs, detail: '' }
  }
  return { status: 'block', repeats, specs, detail: failureTail(r) }
}

/**
 * Last lines of a failed run: the reporter (stdout) ends it; the build log of
 * the webServer (`[WebServer] …` on stderr) is dropped.
 * @param {{ stdout: string, stderr: string }} r
 */
export function failureTail(r) {
  return [
    ...String(r.stderr ?? '')
      .split('\n')
      .filter((l) => !l.startsWith('[WebServer]')),
    ...String(r.stdout ?? '').split('\n'),
  ]
    .filter((l) => l.trim() !== '')
    .slice(-25)
    .join('\n')
}
