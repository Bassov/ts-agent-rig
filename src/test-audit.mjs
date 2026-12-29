#!/usr/bin/env node
/**
 * The monthly test finding: tests that repeat another test (the same body,
 * word for word once comments and spacing are gone) and tests that only
 * check a constant (every statement is `expect(CONSTANT).toBe(literal)`).
 * Neither guards behaviour. This lists them as a finding for the queue
 * (an issue the monthly workflow keeps open); it never deletes a test.
 *
 * Node built-ins only: a workflow runs it from a plain rig checkout.
 * Usage: node src/test-audit.mjs [--root DIR] [--out FILE]; prints the count.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const FINDING_TITLE = 'Monthly test finding'
/** Rows per list in the issue body; GitHub caps a body at 65 536 characters. */
export const ROW_LIMIT = 150
/** A body shorter than this (`() => {}`) is too small to call a repeat. */
const MIN_BODY = 40

const TEST_FILE_RE = /\.(test|spec)\.(c|m)?[jt]sx?$/
const CALL_RE = /(?<![\w.$])(?:it|test)(?:\.(?:only|concurrent|fails))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/g
const CONST_SUBJECT_RE =
  /^(?:[A-Z][A-Z0-9_]*(?:\.[A-Z][A-Z0-9_]*)*|-?\d[\d_]*(?:\.\d+)?|'[^'\\]*'|"[^"\\]*"|true|false|null|undefined)$/
const LITERAL_ARG_RE = /^(?:-?\d[\d_]*(?:\.\d+)?|'[^'\\]*'|"[^"\\]*"|true|false|null|undefined)?$/

/**
 * Index just past the bracket that closes the one at `open` (strings,
 * templates and comments skipped), or -1.
 */
export function matchClose(src, open) {
  const pairs = { '(': ')', '{': '}', '[': ']' }
  const stack = []
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      i = nl < 0 ? src.length : nl
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end < 0 ? src.length : end + 1
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++
      continue
    }
    if (pairs[c]) stack.push(pairs[c])
    else if (c === ')' || c === '}' || c === ']') {
      if (stack.pop() !== c) return -1
      if (stack.length === 0) return i + 1
    }
  }
  return -1
}

/** Comments out, spacing collapsed, so two copies compare equal. */
export function normalize(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(){}[\],;.=>:+\-*/!?&|])\s*/g, '$1')
    .trim()
}

/**
 * The tests of one file: title, line, body (the callback and any options).
 * @returns {{ title: string, line: number, body: string }[]}
 */
export function extractTests(src) {
  const out = []
  CALL_RE.lastIndex = 0
  for (let m; (m = CALL_RE.exec(src)); ) {
    const open = src.indexOf('(', m.index)
    const close = matchClose(src, open)
    if (close < 0) continue
    const body = src.slice(m.index + m[0].length, close - 1)
    out.push({ title: m[2], line: src.slice(0, m.index).split('\n').length, body })
  }
  return out
}

/** `expect(...)` chains of a body: subject text and the chain's full text. */
function expectChains(body) {
  const chains = []
  const re = /(?<![\w.$])expect\s*\(/g
  for (let m; (m = re.exec(body)); ) {
    const open = m.index + m[0].length - 1
    let end = matchClose(body, open)
    if (end < 0) return null
    const subject = body.slice(open + 1, end - 1).trim()
    const args = []
    // .not / .resolves / .toBe(…) …
    for (;;) {
      const mm = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(body.slice(end))
      if (!mm) break
      end += mm[0].length
      if (body[end] === '(') {
        const c = matchClose(body, end)
        if (c < 0) return null
        args.push(body.slice(end + 1, c - 1).trim())
        end = c
      }
    }
    chains.push({ start: m.index, end, subject, args })
    re.lastIndex = end
  }
  return chains
}

/** True when the body does nothing but compare constants with literals. */
export function onlyChecksConstant(body) {
  const chains = expectChains(body)
  if (!chains || chains.length === 0) return false
  if (!chains.every((c) => CONST_SUBJECT_RE.test(c.subject) && c.args.every((a) => LITERAL_ARG_RE.test(a))))
    return false
  let rest = ''
  let at = 0
  for (const c of chains) {
    rest += body.slice(at, c.start)
    at = c.end
  }
  rest += body.slice(at)
  // What is left is the callback's shell: `async () => {`, `;`, `}`, an options object.
  return normalize(rest).replace(/^(async)?(\(\)|function\(\))(=>)?/, '').replace(/[{};]/g, '').trim() === ''
}

/**
 * @param {{ file: string, text: string }[]} files
 * @returns {{ repeats: { a: Loc, b: Loc }[], constants: (Loc & { check: string })[] }}
 * @typedef {{ file: string, line: number, title: string }} Loc
 */
export function auditTests(files) {
  const seen = new Map()
  const repeats = []
  const constants = []
  for (const { file, text } of files) {
    for (const t of extractTests(text)) {
      const loc = { file, line: t.line, title: t.title }
      const key = normalize(t.body)
      if (onlyChecksConstant(t.body)) {
        const check = t.body
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/^(async )?\(\) => \{? ?|;? ?\}$/g, '')
        constants.push({ ...loc, check })
        continue
      }
      if (key.length < MIN_BODY) continue
      const first = seen.get(key)
      if (first) repeats.push({ a: loc, b: first })
      else seen.set(key, loc)
    }
  }
  return { repeats, constants }
}

const where = (l) => `\`${l.file}:${l.line}\` "${l.title.replaceAll('|', '\\|')}"`

/** The issue body. */
export function renderFinding(audit, { runUrl = '' } = {}) {
  const lines = [
    `# ${FINDING_TITLE}`,
    '',
    'Tests that repeat another test or only check a constant guard no behaviour. Each line is a finding for the queue: delete it, fold it into the test it repeats, or make it check behaviour. Nothing was deleted; a test file deleted by a PR still needs the Owner (`test-file-deleted` in pr-policy).',
    ...(runUrl ? ['', `Run: ${runUrl}`] : []),
    '',
    `## Repeats another test (${audit.repeats.length})`,
    '',
    ...audit.repeats.slice(0, ROW_LIMIT).map((r) => `- ${where(r.a)} repeats ${where(r.b)}`),
    ...(audit.repeats.length > ROW_LIMIT ? [`- … and ${audit.repeats.length - ROW_LIMIT} more`] : []),
    '',
    `## Only checks a constant (${audit.constants.length})`,
    '',
    ...audit.constants.slice(0, ROW_LIMIT).map((c) => `- ${where(c)}: \`${c.check.slice(0, 120)}\``),
    ...(audit.constants.length > ROW_LIMIT ? [`- … and ${audit.constants.length - ROW_LIMIT} more`] : []),
    '',
  ]
  return lines.join('\n')
}

/** Test files git holds under `root`, node_modules and fixtures left out. */
export function listTestFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return out
    .split('\0')
    .filter((f) => TEST_FILE_RE.test(f) && !/(^|\/)(node_modules|fixtures|burn-in-fixtures)\//.test(f))
    .sort()
}

/** @returns {{ count: number, markdown: string }} */
export function runTestAudit({ root, runUrl = '' }) {
  const files = listTestFiles(root).map((file) => ({ file, text: fs.readFileSync(path.join(root, file), 'utf8') }))
  const audit = auditTests(files)
  return { count: audit.repeats.length + audit.constants.length, markdown: renderFinding(audit, { runUrl }), audit }
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2)
  const root = path.resolve(arg(argv, 'root') ?? '.')
  const r = runTestAudit({ root, runUrl: process.env.RUN_URL ?? '' })
  const out = arg(argv, 'out')
  if (out) fs.writeFileSync(out, r.markdown)
  else process.stderr.write(r.markdown)
  process.stdout.write(`${r.count}\n`)
}
