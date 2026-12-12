/** T3 Code client detection and `$name` skill prompt/catalog adaptation. */

import type { ContentBlock as AcpContentBlock } from '@agentclientprotocol/sdk'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { assembleAdmittedPrompt } from './content.js'

const EXTERNAL_APP_CONTEXT = /^<external_([a-zA-Z0-9_-]+)(?:\s+updated_at="[^"]*")?>[\s\S]*<\/external_\1>$/
const T3_INSTRUCTIONS_PREFIX = '<t3_code_instructions>\n'
const T3_USER_REQUEST_OPEN = '\n</t3_code_instructions>\n\n<user_request>\n'
const T3_USER_REQUEST_CLOSE = '\n</user_request>'
const T3_SKILL_MENTION = /(^|\s)\$([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g
const CURRENCY_SHORTHAND = /^[0-9]+(?:[kmbt]|e[0-9]+)?$/
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const T3_CLIENTS = new Set([
  't3-code',
  't3-code-provider-test',
  't3-code-provider-probe',
  't3-code-provider-auth',
  't3-code-session-manager',
])

/** Span of a candidate `$name` skill mention inside a single text string. */
export interface T3SkillMention {
  readonly start: number
  readonly end: number
  readonly name: string
}

interface TextRange {
  readonly start: number
  readonly end: number
}

/**
 * Return whether an ACP `clientInfo.name` / `info.name` identifies T3 Code.
 * Only known T3 clients opt in. A shared prefix is insufficient.
 * @param clientName - client name declared during `initialize`.
 * @returns whether T3-specific interaction adaptations apply.
 */
export function isT3CodeClient(clientName: string | undefined): boolean {
  return clientName !== undefined && T3_CLIENTS.has(clientName)
}

/**
 * Format a user-invocable skill name for ACP `available_commands_update`.
 * T3 Code splits `$`-prefixed entries into its native Skills list, while
 * standard ACP v1 clients expect bare slash names.
 * @param name - canonical Harness skill name.
 * @param t3Client - whether the connected client is T3 Code.
 * @returns advertised command name.
 */
export function formatSkillCommandName(name: string, t3Client: boolean): string {
  return t3Client ? `$${name}` : name
}

/**
 * Locate the user-authored span inside one T3 wire text block, skipping
 * T3-injected `<external_*>`, `<runtime_info>`, and `<t3_code_instructions>`
 * wrappers so system text can never trigger a skill.
 * @param text - single ACP wire text block.
 * @returns `[start, end)` range of user-authored text, or undefined to skip.
 */
export function userAuthoredSpan(text: string): TextRange | undefined {
  if (EXTERNAL_APP_CONTEXT.test(text)) return undefined
  if (isRuntimeInfo(text)) return undefined
  if (text.startsWith(T3_INSTRUCTIONS_PREFIX)) {
    const marker = text.indexOf(T3_USER_REQUEST_OPEN)
    if (marker === -1 || !text.endsWith(T3_USER_REQUEST_CLOSE)) return undefined
    return {
      start: marker + T3_USER_REQUEST_OPEN.length,
      end: text.length - T3_USER_REQUEST_CLOSE.length,
    }
  }
  return { start: 0, end: text.length }
}

function isRuntimeInfo(text: string): boolean {
  return text.startsWith('<runtime_info>') && text.includes('</runtime_info>')
}

function lineEndIndex(text: string, from: number): number {
  const newline = text.indexOf('\n', from)
  return newline === -1 ? text.length : newline
}

function findFenceEnd(text: string, afterOpenLine: number, markerChar: string, markerLength: number): number {
  let cursor = afterOpenLine
  const closePattern = new RegExp(`^ {0,3}${markerChar}{${markerLength},}[ \\t]*$`)
  while (cursor < text.length) {
    const end = lineEndIndex(text, cursor)
    const line = text.slice(cursor, end).replace(/\r$/, '')
    const next = end < text.length ? end + 1 : end
    if (closePattern.test(line)) return next
    cursor = next
  }
  return text.length
}

function findInlineCodeEnd(text: string, openEnd: number, ticks: number): number {
  let cursor = openEnd
  while (cursor < text.length) {
    if (text[cursor] !== '`') {
      cursor += 1
      continue
    }
    let end = cursor
    while (end < text.length && text[end] === '`') end += 1
    if (end - cursor === ticks) return end
    cursor = end
  }
  return -1
}

function findDisplayMathEnd(text: string, openEnd: number): number {
  let cursor = openEnd
  while (cursor + 1 < text.length) {
    if (text[cursor] === '\\') {
      cursor += 2
      continue
    }
    if (text[cursor] === '$' && text[cursor + 1] === '$') return cursor + 2
    cursor += 1
  }
  return -1
}

function findInlineMathEnd(text: string, openIndex: number): number {
  const next = text[openIndex + 1]
  if (next === undefined || /\s/.test(next)) return -1
  let cursor = openIndex + 1
  while (cursor < text.length) {
    const char = text[cursor]
    if (char === '\\') {
      cursor += 2
      continue
    }
    if (char === '\n') return -1
    if (char === '$') {
      if (text[cursor + 1] === '$') return -1
      const before = text[cursor - 1] as string
      const after = text[cursor + 1]
      if (!/\s/.test(before) && (after === undefined || !/[0-9]/.test(after))) {
        return cursor + 1
      }
      return -1
    }
    cursor += 1
  }
  return -1
}

function excludedRanges(text: string): TextRange[] {
  const ranges: TextRange[] = []
  let index = 0
  let atLineStart = true
  while (index < text.length) {
    if (atLineStart) {
      const end = lineEndIndex(text, index)
      const line = text.slice(index, end).replace(/\r$/, '')
      const fence = FENCE_OPEN.exec(line)
      if (fence !== null) {
        const marker = fence[1] as string
        const info = fence[2] as string
        if (marker[0] !== '`' || !info.includes('`')) {
          const next = end < text.length ? end + 1 : end
          const fenceEnd = findFenceEnd(text, next, marker[0] as string, marker.length)
          ranges.push({ start: index, end: fenceEnd })
          index = fenceEnd
          atLineStart = true
          continue
        }
      }
    }
    const char = text[index]
    if (char === '\\') {
      index += 2
      atLineStart = false
      continue
    }
    if (char === '`') {
      let runEnd = index
      while (runEnd < text.length && text[runEnd] === '`') runEnd += 1
      const closeEnd = findInlineCodeEnd(text, runEnd, runEnd - index)
      if (closeEnd !== -1) {
        ranges.push({ start: index, end: closeEnd })
        index = closeEnd
        atLineStart = text[index - 1] === '\n'
      } else {
        index = runEnd
        atLineStart = false
      }
      continue
    }
    if (char === '$') {
      if (text[index + 1] === '$') {
        const closeEnd = findDisplayMathEnd(text, index + 2)
        if (closeEnd !== -1) {
          ranges.push({ start: index, end: closeEnd })
          index = closeEnd
          atLineStart = text[index - 1] === '\n'
        } else {
          index += 2
          atLineStart = false
        }
        continue
      }
      const closeEnd = findInlineMathEnd(text, index)
      if (closeEnd !== -1) {
        ranges.push({ start: index, end: closeEnd })
        index = closeEnd
        atLineStart = false
        continue
      }
    }
    atLineStart = char === '\n'
    index += 1
  }
  return ranges
}

/**
 * Find candidate `$name` skill mentions inside user-authored text while
 * excluding fenced code blocks, inline code spans, TeX math spans, uppercase
 * shell variables, and numeric/currency shorthand.
 * @param text - user-authored text slice.
 * @returns candidate mentions in appearance order.
 */
export function findT3SkillMentions(text: string): T3SkillMention[] {
  if (!text.includes('$')) return []
  const excluded = excludedRanges(text)
  let range = 0
  const mentions: T3SkillMention[] = []
  for (const match of text.matchAll(T3_SKILL_MENTION)) {
    const name = match[2] as string
    if (!/[a-z]/.test(name) || CURRENCY_SHORTHAND.test(name)) continue
    const start = match.index + (match[1] as string).length
    const end = match.index + match[0].length
    // Both lists are ordered. Visit each excluded span at most once.
    while (range < excluded.length && excluded[range]!.end <= start) range++
    if (range < excluded.length && excluded[range]!.start < end) continue
    mentions.push({ start, end, name })
  }
  return mentions
}

function rewriteMentions(text: string, mentions: readonly T3SkillMention[], valid: ReadonlySet<string>): string {
  let result = ''
  let cursor = 0
  for (const mention of mentions) {
    if (!valid.has(mention.name)) continue
    result += `${text.slice(cursor, mention.start)}/${mention.name}`
    cursor = mention.end
  }
  return cursor === 0 ? text : `${result}${text.slice(cursor)}`
}

/**
 * Adapt validated T3 `$name` skill mentions in user-authored prompt text into
 * Harness's native `/name` user-gesture syntax so `dsh-tool-skill` performs
 * durable `agent/pre-step` skill injection under its own visibility rules.
 *
 * Unknown names, model-only skills, skills shadowed by real commands, and
 * non-user-authored T3 wrapper blocks remain verbatim.
 * @param prompt - original ACP wire prompt blocks.
 * @param content - admitted Harness content blocks (with persisted image refs).
 * @param resolveSkill - async validator checking command precedence, cwd, agent
 * scope, user-invocability, and cancellation for one candidate skill name.
 * @param signal - request cancellation signal.
 * @returns original `content` when unchanged, or reconstructed blocks with
 * validated `$name` mentions rewritten to `/name`.
 */
export async function adaptT3SkillPrompt(
  prompt: readonly AcpContentBlock[],
  content: ContentBlock[],
  resolveSkill: (name: string) => Promise<boolean>,
  signal: AbortSignal,
): Promise<ContentBlock[]> {
  const candidatesByBlock = new Map<number, T3SkillMention[]>()
  const uniqueNames = new Set<string>()
  // Admission joins neighboring text blocks without a separator. Never turn a
  // validated "$foo" followed by "bar" in another block into a "/foobar" gesture.
  const blocks = prompt.filter(block => block.type !== 'text' || block.text.length > 0)
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.type !== 'text') continue
    const span = userAuthoredSpan(block.text)
    if (span === undefined) continue
    const slice = block.text.slice(span.start, span.end)
    const previous = blocks[blockIndex - 1]
    const next = blocks[blockIndex + 1]
    const mentions = findT3SkillMentions(slice).map(mention => ({
      start: span.start + mention.start,
      end: span.start + mention.end,
      name: mention.name,
    })).filter(({ start, end }) =>
      !(start === 0 && previous?.type === 'text' && /\S$/.test(previous.text) && !EXTERNAL_APP_CONTEXT.test(previous.text))
      && !(end === block.text.length && next?.type === 'text' && /^\S/.test(next.text) && !isRuntimeInfo(next.text)))
    if (mentions.length === 0) continue
    candidatesByBlock.set(blockIndex, mentions)
    for (const mention of mentions) uniqueNames.add(mention.name)
  }
  if (uniqueNames.size === 0) return content

  const valid = new Set<string>()
  for (const name of uniqueNames) {
    signal.throwIfAborted()
    if (await resolveSkill(name)) valid.add(name)
    signal.throwIfAborted()
  }
  if (valid.size === 0) return content

  const rewritten = blocks.map((block, index) => {
    const mentions = candidatesByBlock.get(index)
    if (mentions === undefined || block.type !== 'text') return block
    // T3 prepends app context and appends runtime info as separate text
    // blocks. Keep a whitespace delimiter around a validated edge gesture.
    const first = mentions[0]!
    const last = mentions.at(-1)!
    const prev = blocks[index - 1]
    const next = blocks[index + 1]
    const before = first.start === 0 && valid.has(first.name) && prev?.type === 'text' && /\S$/.test(prev.text)
    const after = last.end === block.text.length && valid.has(last.name) && next?.type === 'text' && /^\S/.test(next.text)
    const text = rewriteMentions(block.text, mentions, valid)
    return { ...block, text: (before ? '\n' : '') + text + (after ? '\n' : '') }
  })
  return assembleAdmittedPrompt(rewritten, content.flatMap(block => block.type === 'image' ? [block.attachment] : []))
}
