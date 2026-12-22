/**
 * Task file: the task a factory launcher (or a person) puts into the worktree
 * at `.cache/agent/task.md`. When it exists it replaces the in-repo roadmap
 * (`docs/roadmap.md` + `docs/roadmap/<M>/<slug>.md`) for every `agent` command.
 * It is never committed: `.cache/` is git-ignored by the host.
 *
 *   ---
 *   slug: my-task
 *   title: One line
 *   tag: feature
 *   branch: feat/my-task   (optional)
 *   ---
 *
 *   ## Why / ## Scope / ## Done when
 */
import fs from 'node:fs'
import path from 'node:path'

export const TASK_FILE_REL = '.cache/agent/task.md'
export const ROADMAP_INDEX_REL = 'docs/roadmap.md'
export const TASK_TAGS = Object.freeze([
  'prep',
  'feature',
  'fix',
  'lite',
  'process',
])

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const BRANCH_RE = /^(?:feat|fix)\/[A-Za-z0-9][A-Za-z0-9._-]*$/

export class TaskFileError extends Error {}

/**
 * @typedef {{
 *   source: 'task-file',
 *   file: string,
 *   slug: string,
 *   title: string,
 *   tag: string,
 *   branch: string | null,
 *   body: string,
 *   doneWhen: string | null,
 * }} Task
 */

export function taskFilePath(root) {
  return path.join(root, TASK_FILE_REL)
}

export function hasTaskFile(root) {
  return fs.existsSync(taskFilePath(root))
}

function unquote(v) {
  const m = /^(["'])(.*)\1$/.exec(v)
  return m ? m[2] : v
}

/**
 * @param {string} text
 * @returns {Task}
 */
export function parseTaskFile(text) {
  const lines = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  let i = 0
  while (i < lines.length && lines[i].trim() === '') i++
  if (lines[i]?.trim() !== '---')
    throw new TaskFileError(
      `${TASK_FILE_REL}: the first line must be "---" (front matter with slug, title, tag)`,
    )
  const end = lines.findIndex((l, n) => n > i && l.trim() === '---')
  if (end < 0)
    throw new TaskFileError(
      `${TASK_FILE_REL}: front matter is not closed with "---"`,
    )

  /** @type {string[]} */
  const problems = []
  /** @type {Map<string, string>} */
  const meta = new Map()
  for (let n = i + 1; n < end; n++) {
    const l = lines[n]
    // Comments and nested values of keys the rig does not use.
    if (l.trim() === '' || /^(?:\s|#|- )/.test(l)) continue
    const m = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(l)
    if (!m) {
      problems.push(`line ${n + 1} is not "key: value"`)
      continue
    }
    const key = m[1].toLowerCase()
    if (meta.has(key)) problems.push(`"${key}" is given twice`)
    meta.set(key, unquote((m[2] ?? '').trim()))
  }

  const slug = meta.get('slug') ?? ''
  const title = meta.get('title') ?? ''
  const tag = (meta.get('tag') ?? '').toLowerCase()
  const branch = meta.get('branch') || null
  if (!slug) problems.push('"slug" is missing')
  else if (!SLUG_RE.test(slug))
    problems.push(`slug "${slug}" is not kebab-case [a-z0-9-]`)
  if (!title) problems.push('"title" is missing')
  if (!tag) problems.push(`"tag" is missing (${TASK_TAGS.join('|')})`)
  else if (!TASK_TAGS.includes(tag))
    problems.push(`tag "${tag}" is not one of ${TASK_TAGS.join('|')}`)
  if (branch && !BRANCH_RE.test(branch))
    problems.push(`branch "${branch}" is not feat/<name> or fix/<name>`)
  if (problems.length)
    throw new TaskFileError(`${TASK_FILE_REL}: ${problems.join('; ')}`)

  const body = lines
    .slice(end + 1)
    .join('\n')
    .trim()
  return {
    source: 'task-file',
    file: TASK_FILE_REL,
    slug,
    title,
    tag,
    branch,
    body,
    doneWhen: extractDoneWhen(body),
  }
}

/**
 * @param {string} root
 * @returns {Task | null} null when there is no task file; throws TaskFileError when it is invalid
 */
export function readTaskFile(root) {
  if (!hasTaskFile(root)) return null
  return parseTaskFile(fs.readFileSync(taskFilePath(root), 'utf8'))
}

/**
 * The task file when it exists, null when the host still has the in-repo
 * roadmap; throws when there is neither.
 * @param {string} root
 */
export function requireTaskSource(root) {
  const task = readTaskFile(root)
  if (task) return task
  if (fs.existsSync(path.join(root, ROADMAP_INDEX_REL))) return null
  throw new TaskFileError(
    `no task: neither ${TASK_FILE_REL} nor ${ROADMAP_INDEX_REL} exists under ${root}. The factory launcher writes ${TASK_FILE_REL}; to work by hand, write it yourself: front matter (slug, title, tag: ${TASK_TAGS.join('|')}, optional branch) between "---" lines, then ## Why / ## Scope / ## Done when (see "Task file" in the ts-agent-rig README)`,
  )
}

/**
 * True when `branch` is the task's own branch. The feat/fix prefix is not
 * compared: re-tagging a task mid-run must not disown its branch.
 * @param {Task} task
 * @param {string | null | undefined} branch
 */
export function taskOwnsBranch(task, branch) {
  const b = String(branch ?? '').trim()
  if (task.branch && b === task.branch) return true
  return b.replace(/^(?:feat|fix)\//, '') === task.slug && b !== task.slug
}

/**
 * Tolerant read for checks that only want the slug or a hint: a missing,
 * invalid or foreign task file is null.
 * @param {string} root
 * @param {string | null | undefined} branch
 * @returns {Task | null}
 */
export function taskForBranch(root, branch) {
  try {
    const task = readTaskFile(root)
    return task && taskOwnsBranch(task, branch) ? task : null
  } catch {
    return null
  }
}

const DONE_HEADING_RE = /^#{2,4}\s+Done when\b:?\s*$/i
const DONE_LINE_RE =
  /^(?:[-*]\s+)?(?:\*\*Done when:\*\*|\*\*Done when\*\*:|Done when:)\s*(.*)$/i

/** Lines with a flag for those inside a ``` fence (headings there are text). */
function fencedLines(text) {
  let fenced = false
  return String(text ?? '')
    .split('\n')
    .map((line) => {
      const mark = /^\s*(?:```|~~~)/.test(line)
      const inside = fenced || mark
      if (mark) fenced = !fenced
      return { line, inside }
    })
}

/**
 * Text of `## Done when`, or of a `- **Done when:** …` line with its
 * continuation lines. Null when absent, empty or still "TODO".
 * @param {string} body
 * @returns {string | null}
 */
export function extractDoneWhen(body) {
  const lines = fencedLines(body)
  /** @type {string[]} */
  let out = []
  const heading = lines.findIndex(
    (l) => !l.inside && DONE_HEADING_RE.test(l.line),
  )
  if (heading >= 0) {
    for (const l of lines.slice(heading + 1)) {
      if (!l.inside && /^#{1,4}\s/.test(l.line)) break
      out.push(l.line)
    }
  } else {
    const at = lines.findIndex((l) => !l.inside && DONE_LINE_RE.test(l.line))
    if (at < 0) return null
    const first = /** @type {RegExpExecArray} */ (
      DONE_LINE_RE.exec(lines[at].line)
    )[1]
    out.push(first)
    // An empty first line is a label over a list; else only indented lines
    // (or wrapped text of a non-bullet line) belong to it.
    const wasBullet = /^[-*]\s/.test(lines[at].line)
    for (const l of lines.slice(at + 1)) {
      const t = l.line
      if (!l.inside) {
        if (/^#{1,6}\s/.test(t) || /^(?:[-*]\s+)?\*\*[^*]+(?::\*\*|\*\*:)/.test(t)) break
        if (t.trim() === '') {
          if (out.some((x) => x.trim() !== '')) break
          continue
        }
        const indented = /^\s/.test(t)
        if (!indented && first && (wasBullet || /^[-*]\s/.test(t))) break
      }
      out.push(t)
    }
  }
  const text = out.join('\n').replace(/^\n+/, '').trimEnd()
  const bare = text.replace(/^\s*(?:[-*]\s+)?(?:\[[ xX]\]\s*)?/, '').trim()
  return !bare || /^TODO\b[^\n]*$/i.test(bare) ? null : text
}

/**
 * What a task needs before work starts or its PR opens: a filled scope and an
 * acceptance criterion. Throws TaskFileError.
 * @param {Task} task
 */
export function assertTaskReady(task) {
  /** @type {string[]} */
  const problems = []
  if (/^\s*- \[ \] TODO\b/m.test(task.body))
    problems.push('the scope still has a TODO placeholder')
  if (!task.doneWhen)
    problems.push(
      'no "Done when" (write a ## Done when section or a "- **Done when:** …" line)',
    )
  if (problems.length)
    throw new TaskFileError(`${TASK_FILE_REL}: ${problems.join('; ')}`)
}

const SECRET_RES = Object.freeze([
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[a-z]-)[\w-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b\d{8,10}:[\w-]{35}(?![\w-])/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g,
  /(?<=:\/\/)[^\s/@]+:[^\s/@]+(?=@)/g,
])
/** Absolute paths of the machine that wrote the task (not URLs or repo paths). */
const LOCAL_PATH_RE =
  /(?<![\w.-])(?:\/(?:home|Users|root|tmp|mnt\/[a-z])\/|~\/|[A-Za-z]:(?:\\|\/Users\/))[^\s`'"<>()[\]]+/g

/**
 * Task text as it may appear in a PR body, which is public in a public repo:
 * local paths and well-known token shapes are cut, HTML comments are shown as
 * text (they would hide lines or fake the block's end marker).
 * @param {string} text
 */
export function publicText(text) {
  let out = String(text ?? '')
  for (const re of SECRET_RES) out = out.replace(re, '[secret removed]')
  return out
    .replace(LOCAL_PATH_RE, '[local path]')
    .replaceAll('<!--', '&lt;!--')
}

const SECTION_START = '<!-- agent:task -->'
const SECTION_END = '<!-- /agent:task -->'

/**
 * `## Task` block for the PR body. Done when is a quote so that no line of it
 * can start with a waiver prefix (`Owner-approved scope change:`,
 * `Flaky-journal:`) or a heading.
 * @param {Task} task
 */
export function renderTaskSection(task) {
  const burnIn = /^Burn-in:\s*\d+\s*$/m.exec(task.body)
  return [
    SECTION_START,
    '## Task',
    '',
    `\`${task.slug}\` (${task.tag}): ${publicText(task.title)}`,
    '',
    '**Done when:**',
    '',
    ...publicText(task.doneWhen ?? '')
      .split('\n')
      .map((l) => (l.trim() ? `> ${l}` : '>')),
    ...(burnIn ? ['', burnIn[0].trim()] : []),
    SECTION_END,
  ].join('\n')
}

/**
 * Put the task block first in a PR body, replacing an older generated one.
 * @param {string} body
 * @param {Task} task
 */
export function withTaskSection(body, task) {
  const text = String(body ?? '').replaceAll('\r\n', '\n')
  const block = renderTaskSection(task)
  const start = text.indexOf(SECTION_START)
  const end = text.indexOf(SECTION_END)
  if (start >= 0 && end > start)
    return `${text.slice(0, start)}${block}${text.slice(end + SECTION_END.length)}`
  return `${block}\n\n${text.replace(/^\n+/, '')}`
}
