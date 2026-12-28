/**
 * Entry of `pnpm agent manual-qa`: from the host's first paint to the screen
 * a scenario starts on. Two trees are known: the old one (`home-screen` →
 * `start-session` → `editor-shell`) and Polka (`main.po-root[data-surface]`,
 * accepted as Start on any surface).
 */

export const ENTRY_TIMEOUT_MS = 15000

export const ENTRY_SELECTORS = Object.freeze({
  home: '[data-testid="home-screen"]',
  start: '[data-testid="start-session"]',
  shell: '[data-testid="editor-shell"]',
  polka: 'main.po-root[data-surface]',
})

/**
 * The page a scenario opens: the base URL (its path and query kept, so
 * `--base-url 'http://host/?ui=polka'` picks a tree) with `perf=1`.
 * @param {string} baseUrl
 * @returns {string}
 */
export function entryUrl(baseUrl) {
  const url = new URL(baseUrl)
  if (!url.searchParams.has('perf')) url.searchParams.set('perf', '1')
  return url.href
}

/**
 * One line of a Playwright error: the first, plus the "intercepts pointer
 * events" line when an overlay took the click.
 * @param {unknown} err
 * @returns {string}
 */
export function errorLine(err) {
  const raw = err instanceof Error ? err.message : String(err)
  // eslint-disable-next-line no-control-regex -- Playwright colours its log lines
  const text = raw.replace(/\u001b\[[0-9;]*m/g, '')
  const lines = text.split('\n').map((l) => l.trim())
  const intercept = lines.find((l) => /intercepts pointer events/.test(l))
  return intercept ? `${lines[0]} (${intercept})` : lines[0]
}

/**
 * @typedef {{
 *   waitFor(opts: { state: 'attached' | 'visible', timeout: number }): Promise<unknown>,
 *   isVisible(): Promise<boolean>,
 *   getAttribute(name: string): Promise<string | null>,
 *   click(opts: { timeout: number }): Promise<unknown>,
 *   first(): EntryLocator,
 * }} EntryLocator
 * @typedef {{ locator(selector: string): EntryLocator }} EntryPage
 * @typedef {{ tree: 'polka', surface: string }
 *   | { tree: 'old' }
 *   | { problem: string }} EntryResult
 */

/**
 * Wait for the first screen of either tree (no fixed delay: under a 4× CPU
 * throttle a dev-server load paints well after 300 ms), then open the old
 * tree's editor. Polka's root is Start as it stands.
 * @param {EntryPage} page
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<EntryResult>}
 */
export async function reachStart(page, opts = {}) {
  const timeout = opts.timeout ?? ENTRY_TIMEOUT_MS
  const any = [ENTRY_SELECTORS.home, ENTRY_SELECTORS.shell, ENTRY_SELECTORS.polka]
  try {
    await page
      .locator(any.join(', '))
      .first()
      .waitFor({ state: 'attached', timeout })
  } catch {
    return {
      problem: `none of home-screen, editor-shell, ${ENTRY_SELECTORS.polka} within ${timeout} ms`,
    }
  }
  const polka = page.locator(ENTRY_SELECTORS.polka).first()
  const surface = await polka.getAttribute('data-surface').catch(() => null)
  if (surface) return { tree: 'polka', surface }

  const visible = (/** @type {string} */ sel) =>
    page
      .locator(sel)
      .first()
      .isVisible()
      .catch(() => false)
  if ((await visible(ENTRY_SELECTORS.home)) && (await visible(ENTRY_SELECTORS.start))) {
    try {
      await page.locator(ENTRY_SELECTORS.start).first().click({ timeout })
    } catch (err) {
      return { problem: `start-session click failed: ${errorLine(err)}` }
    }
    try {
      await page
        .locator(ENTRY_SELECTORS.shell)
        .first()
        .waitFor({ state: 'visible', timeout })
    } catch {
      return { problem: `editor-shell not visible ${timeout} ms after start-session` }
    }
  }
  if (await visible(ENTRY_SELECTORS.shell)) return { tree: 'old' }
  return { problem: 'editor-shell missing' }
}
