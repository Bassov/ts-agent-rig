import { describe, expect, it } from 'vitest'
import {
  ENTRY_SELECTORS,
  entryUrl,
  errorLine,
  reachStart,
} from '../../src/manual-qa-entry.mjs'

type Node = { visible: boolean; attrs?: Record<string, string> }

/** A page whose DOM is a map of selector → node; `click` may change it. */
function fakePage(
  dom: Record<string, Node>,
  onClick: (sel: string, dom: Record<string, Node>) => void = () => {},
) {
  const clicks: string[] = []
  const nodeOf = (sel: string) =>
    sel
      .split(', ')
      .map((s) => dom[s])
      .find(Boolean)
  const locator = (sel: string) => {
    const loc = {
      first: () => loc,
      waitFor: async ({ state }: { state: 'attached' | 'visible' }) => {
        const node = nodeOf(sel)
        if (!node || (state === 'visible' && !node.visible)) {
          throw new Error(`Timeout waiting for ${sel}`)
        }
      },
      isVisible: async () => Boolean(nodeOf(sel)?.visible),
      getAttribute: async (name: string) => nodeOf(sel)?.attrs?.[name] ?? null,
      click: async () => {
        clicks.push(sel)
        onClick(sel, dom)
      },
    }
    return loc
  }
  return { page: { locator }, clicks }
}

describe('manual-qa entry', () => {
  it('accepts the Polka root as Start without a click', async () => {
    const { page, clicks } = fakePage({
      [ENTRY_SELECTORS.polka]: {
        visible: true,
        attrs: { 'data-surface': 'welcome' },
      },
    })
    await expect(reachStart(page, { timeout: 10 })).resolves.toEqual({
      tree: 'polka',
      surface: 'welcome',
    })
    expect(clicks).toEqual([])
  })

  it('opens the old tree editor through start-session', async () => {
    const { page, clicks } = fakePage(
      {
        [ENTRY_SELECTORS.home]: { visible: true },
        [ENTRY_SELECTORS.start]: { visible: true },
      },
      (sel, dom) => {
        if (sel === ENTRY_SELECTORS.start) {
          dom[ENTRY_SELECTORS.shell] = { visible: true }
        }
      },
    )
    await expect(reachStart(page, { timeout: 10 })).resolves.toEqual({
      tree: 'old',
    })
    expect(clicks).toEqual([ENTRY_SELECTORS.start])
  })

  it('names the click failure instead of a bare missing editor', async () => {
    const { page } = fakePage({
      [ENTRY_SELECTORS.home]: { visible: true },
      [ENTRY_SELECTORS.start]: { visible: true },
    })
    const startLoc = page.locator
    page.locator = (sel: string) => {
      const loc = startLoc(sel)
      if (sel === ENTRY_SELECTORS.start) {
        loc.click = async () => {
          throw new Error(
            'locator.click: Timeout 10ms exceeded.\n  - <header class="welcome"> intercepts pointer events\n  - retrying',
          )
        }
      }
      return loc
    }
    await expect(reachStart(page, { timeout: 10 })).resolves.toEqual({
      problem:
        'start-session click failed: locator.click: Timeout 10ms exceeded. (- <header class="welcome"> intercepts pointer events)',
    })
  })

  it('reports a page with neither tree', async () => {
    const { page } = fakePage({})
    await expect(reachStart(page, { timeout: 10 })).resolves.toEqual({
      problem: `none of home-screen, editor-shell, ${ENTRY_SELECTORS.polka} within 10 ms`,
    })
  })

  it('keeps the base path and query and adds perf=1', () => {
    expect(entryUrl('http://127.0.0.1:4173')).toBe(
      'http://127.0.0.1:4173/?perf=1',
    )
    expect(entryUrl('http://127.0.0.1:5173/?ui=polka')).toBe(
      'http://127.0.0.1:5173/?ui=polka&perf=1',
    )
    expect(entryUrl('http://h/?perf=0')).toBe('http://h/?perf=0')
  })

  it('reduces an error to one line', () => {
    expect(errorLine(new Error('a\nb'))).toBe('a')
    expect(errorLine('plain')).toBe('plain')
    expect(
      errorLine(
        new Error('click: Timeout\n\u001b[2m  - <header> intercepts pointer events\u001b[22m'),
      ),
    ).toBe('click: Timeout (- <header> intercepts pointer events)')
  })
})
