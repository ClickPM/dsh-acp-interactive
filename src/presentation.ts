/** Tool-owned render-intent projection onto ACP tool cards. */

import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {
  ContentBlock as AcpContentBlock,
  SessionNotification,
} from '@agentclientprotocol/sdk'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type ToolRegistry from '@deepseek-ai/dsh-tools'
import type {
  TerminalResultView,
  ToolCallView,
  ToolResultView,
} from '@deepseek-ai/dsh-tools'
import type { McpToolIdentity } from './mcp.js'

/** Maximum retained text characters per projected ACP tool card payload. */
export const MAX_TOOL_CARD_TEXT_CHARS = 32_768
/** Prefix prepended when UI-only projection trims the earlier portion of a long log. */
export const TOOL_CARD_TRUNCATION_MARKER = '[Earlier output truncated]\n\n'

/** Per-session terminal capability and workspace used by the projection. */
export interface TerminalRendering {
  /** Whether the editor advertised the Zed terminal-card extension. */
  enabled: boolean
  /** Limit text previews on T3 without clipping other editors' output. */
  maxTextChars?: number
  /**
   * Send commands as structured fields: `rawInput.command` and `rawInput.description`
   * on the call, `rawOutput.output` and `rawOutput.exitCode` on the result, and unfenced
   * result text. T3 Code reads command rows from these fields.
   */
  structuredCommands?: boolean
  /** Absolute session workspace when one was recorded. */
  cwd: string | undefined
}

/** An ACP update for a pending or completed tool call. */
export type ToolCallSessionUpdate =
  | Extract<SessionNotification['update'], { sessionUpdate: 'tool_call' }>
  | Extract<SessionNotification['update'], { sessionUpdate: 'tool_call_update' }>

type AcpToolCallContent =
  | { type: 'content'; content: AcpContentBlock }
  | { type: 'diff'; path: string; oldText: string | null; newText: string }
  | { type: 'terminal'; terminalId: string }

interface PendingCall {
  name: string
  args: unknown
  card: ToolCallView['card']
  mcpIdentity: McpToolIdentity | undefined
}

/**
 * Resolve tool-owned presentation methods and retain call arguments for the matching result.
 */
export class ToolPresenter {
  private readonly pending = new Map<string, PendingCall>()

  /**
   * @param tools - registry that owns presentation callbacks.
   * @param onError - contained diagnostic sink for a faulty presenter.
   * @param agent - exact agent used to resolve scoped tools.
   */
  constructor(
    private readonly tools: Pick<ToolRegistry, 'get'>,
    private readonly onError: (message: string) => void,
    private readonly agent: Agent,
  ) {}

  /**
   * Resolve and remember a pending call view.
   * @param callId - durable call identity.
   * @param name - registered tool name.
   * @param argumentsJson - raw model-produced arguments.
   * @returns the tool-owned view or a generic fallback.
   */
  call(
    callId: string,
    name: string,
    argumentsJson: string,
    mcpIdentity?: McpToolIdentity,
  ): ToolCallView {
    const args = parseArguments(argumentsJson)
    let view: ToolCallView | undefined
    try {
      view = this.tools.get(name, this.agent)?.presentCall?.(args)
    } catch (error: unknown) {
      this.onError(`acp-interactive: tool "${name}" presentCall failed: ${String(error)}`)
    }
    const resolved = view ?? { card: 'generic', title: name, kind: 'other', rawInput: args }
    this.pending.set(callId, { name, args, card: resolved.card, mcpIdentity })
    return resolved
  }

  /**
   * Read the verified MCP identity recorded when this pending call started.
   * @param callId - durable call identity.
   * @returns verified MCP identity, or undefined for non-MCP or replayed calls.
   */
  identityOf(callId: string): McpToolIdentity | undefined {
    return this.pending.get(callId)?.mcpIdentity
  }

  /**
   * Resolve and consume the completed result view.
   * @param callId - durable call identity.
   * @param content - model-facing result blocks.
   * @param isError - whether tool execution failed.
   * @param meta - persisted tool-private presentation metadata.
   * @returns the tool-owned result view or a generic raw-content fallback.
   */
  result(callId: string, content: ContentBlock[], isError: boolean, meta?: JsonValue): ToolResultView {
    const call = this.pending.get(callId)
    this.pending.delete(callId)
    if (call === undefined) return { card: 'generic', content }
    let view: ToolResultView | undefined
    try {
      view = this.tools.get(call.name, this.agent)?.presentResult?.(
        call.args,
        { content, isError, ...meta === undefined ? {} : { meta } },
      )
    } catch (error: unknown) {
      this.onError(`acp-interactive: tool "${call.name}" presentResult failed: ${String(error)}`)
    }
    if (view === undefined) return { card: 'generic', content }
    if (view.card === 'terminal' && call.card !== 'terminal') return { card: 'generic', content }
    if (view.card === 'generic' && view.content === undefined) return { ...view, content }
    if (view.card === 'read' && view.content === undefined) return { ...view, content }
    if (view.card === 'search' || view.card === 'web') {
      return { card: 'generic', ...view.title === undefined ? {} : { title: view.title }, content }
    }
    return view
  }
}

/**
 * Build an ACP pending tool-card update from a tool-owned call view.
 * @param callId - durable call identity.
 * @param view - tool-owned pending view.
 * @param terminal - session terminal capability and cwd.
 * @returns one `tool_call` session update.
 */
export function projectToolCall(
  callId: string,
  view: ToolCallView,
  terminal: TerminalRendering,
  mcpIdentity?: McpToolIdentity,
): ToolCallSessionUpdate {
  switch (view.card) {
    case 'generic': {
      const meta = mergeCardMeta(undefined, mcpIdentity)
      return {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: displayTitle(view.title, view.locations?.[0]?.path, terminal.cwd),
        kind: view.kind ?? 'other',
        status: 'in_progress',
        ...view.rawInput === undefined ? {} : { rawInput: genericRawInput(view, terminal) },
        ...view.locations === undefined ? {} : { locations: view.locations },
        ...view.content === undefined ? {} : { content: projectContent(view.content, terminal.maxTextChars) },
        ...meta === undefined ? {} : { _meta: meta },
      }
    }
    case 'diff': {
      const path = view.locations?.[0]?.path ?? view.diffs[0]?.path
      const meta = mergeCardMeta(undefined, mcpIdentity)
      return {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: displayTitle(view.title, path, terminal.cwd),
        kind: 'edit',
        status: 'in_progress',
        ...view.locations === undefined ? {} : { locations: view.locations },
        ...view.diffs.length === 0 ? {} : { content: projectDiffs(view.diffs) },
        ...meta === undefined ? {} : { _meta: meta },
      }
    }
    case 'terminal': {
      const description: AcpToolCallContent[] = view.description === undefined
        ? []
        : [{ type: 'content', content: { type: 'text', text: view.description } }]
      const content: AcpToolCallContent[] = terminal.enabled
        ? [...description, { type: 'terminal', terminalId: callId }]
        : description
      const terminalMeta = terminal.enabled
        ? { terminal_info: { terminal_id: callId, cwd: terminalCwd(view.cwd, terminal.cwd) } }
        : undefined
      const meta = mergeCardMeta(terminalMeta, mcpIdentity)
      return {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: view.title,
        kind: 'execute',
        status: 'in_progress',
        rawInput: terminal.structuredCommands === true
          ? { command: view.title, ...view.description === undefined ? {} : { description: view.description } }
          : view.title,
        ...content.length === 0 ? {} : { content },
        ...meta === undefined ? {} : { _meta: meta },
      }
    }
    default:
      return assertNever(view, 'ToolCallView.card')
  }
}

/**
 * Build an ACP completed tool-card update from a tool-owned result view.
 * @param callId - durable call identity.
 * @param view - tool-owned completed view.
 * @param isError - whether execution failed.
 * @param terminal - session terminal capability and cwd.
 * @param mcpIdentity - verified MCP server/tool identity when applicable.
 * @returns one `tool_call_update` session update.
 */
export function projectToolResult(
  callId: string,
  view: ToolResultView,
  isError: boolean,
  terminal: TerminalRendering,
  mcpIdentity?: McpToolIdentity,
): ToolCallSessionUpdate {
  const status = isError ? 'failed' as const : 'completed' as const
  switch (view.card) {
    case 'terminal':
      return projectTerminalResult(callId, view, status, terminal, mcpIdentity)
    case 'diff': {
      const title = view.title === undefined
        ? undefined
        : displayTitle(view.title, view.diffs[0]?.path, terminal.cwd)
      const meta = mergeCardMeta(undefined, mcpIdentity)
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status,
        ...title === undefined ? {} : { title },
        ...view.diffs.length === 0 ? {} : { content: projectDiffs(view.diffs) },
        ...meta === undefined ? {} : { _meta: meta },
      }
    }
    case 'generic':
      return genericResult(callId, status, view.title, view.content, mcpIdentity, terminal.maxTextChars)
    case 'read':
      return {
        ...genericResult(callId, status, view.title, view.content, mcpIdentity, terminal.maxTextChars),
        locations: [{ path: view.path, line: view.offset }],
      }
    case 'search':
    case 'web':
      return genericResult(callId, status, view.title, undefined, mcpIdentity)
    default:
      return assertNever(view, 'ToolResultView.card')
  }
}

function genericResult(
  callId: string,
  status: 'completed' | 'failed',
  title: string | undefined,
  content: ContentBlock[] | undefined,
  mcpIdentity: McpToolIdentity | undefined,
  maxTextChars?: number,
): ToolCallSessionUpdate {
  const meta = mergeCardMeta(undefined, mcpIdentity)
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: callId,
    status,
    ...title === undefined ? {} : { title },
    ...content === undefined ? {} : { content: projectContent(content, maxTextChars) },
    ...meta === undefined ? {} : { _meta: meta },
  }
}

function projectTerminalResult(
  callId: string,
  view: TerminalResultView,
  status: 'completed' | 'failed',
  terminal: TerminalRendering,
  mcpIdentity: McpToolIdentity | undefined,
): ToolCallSessionUpdate {
  const output = view.output ?? ''
  const structured = terminal.structuredCommands === true
  if (!terminal.enabled) {
    const body = boundToolCardText(output.replace(/\n+$/, ''), terminal.maxTextChars)
    const meta = mergeCardMeta(undefined, mcpIdentity)
    return {
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      status,
      content: [{
        type: 'content',
        content: { type: 'text', text: structured ? body : `\`\`\`console\n${body}\n\`\`\`` },
      }],
      ...structured ? { rawOutput: commandOutput(body, view) } : {},
      ...view.title === undefined ? {} : { title: view.title },
      ...meta === undefined ? {} : { _meta: meta },
    }
  }
  const data = boundToolCardText(output, terminal.maxTextChars)
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: callId,
    status,
    ...structured ? { rawOutput: commandOutput(data, view) } : {},
    ...view.title === undefined ? {} : { title: view.title },
    _meta: {
      terminal_output: { terminal_id: callId, data },
      ...terminalExit(callId, view),
      ...mcpIdentity === undefined ? {} : { serverId: mcpIdentity.serverId, toolName: mcpIdentity.toolName },
    },
  }
}

/** Command output and exit status in the field names T3 Code reads from `rawOutput`. */
function commandOutput(output: string, view: TerminalResultView): Record<string, unknown> {
  return { output, ...view.exitCode === undefined ? {} : { exitCode: view.exitCode } }
}

/**
 * Keep a tool-owned generic `rawInput`, except that an `execute` card's command
 * string becomes `{ command }` for clients that read commands as structured fields.
 */
function genericRawInput(
  view: Extract<ToolCallView, { card: 'generic' }>,
  terminal: TerminalRendering,
): unknown {
  return terminal.structuredCommands === true && view.kind === 'execute' && typeof view.rawInput === 'string'
    ? { command: view.rawInput }
    : view.rawInput
}

function terminalExit(callId: string, view: TerminalResultView): Record<string, unknown> {
  if (view.signal !== undefined) return { terminal_exit: { terminal_id: callId, signal: view.signal } }
  if (view.exitCode !== undefined) return { terminal_exit: { terminal_id: callId, exit_code: view.exitCode } }
  return {}
}

function projectDiffs(diffs: readonly { path: string; oldText: string | null; newText: string }[]): AcpToolCallContent[] {
  return diffs.map(diff => ({ type: 'diff', ...diff }))
}

/**
 * Bound one UI-only tool card text payload to its trailing window without
 * splitting a UTF-16 surrogate pair. Durable session logs stay untouched.
 */
export function boundToolCardText(text: string, maxChars = Infinity): string {
  if (text.length <= maxChars) return text
  const tail = text.slice(Math.max(0, text.length - maxChars)).replace(/^[\uDC00-\uDFFF]/u, '')
  return `${TOOL_CARD_TRUNCATION_MARKER}${tail}`
}

/** Project text content blocks onto bounded generic ACP tool-card content items. */
export function projectContent(
  blocks: readonly ContentBlock[],
  maxChars = Infinity,
): AcpToolCallContent[] {
  const texts = blocks.flatMap(block => block.type === 'text' ? [block.text] : [])
  const total = texts.reduce((sum, text) => sum + text.length, 0)
  if (total <= maxChars) {
    return texts.map(text => ({ type: 'content', content: { type: 'text', text } }))
  }
  const retained: string[] = []
  let remaining = maxChars
  for (let index = texts.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const text = texts[index] as string
    if (text.length <= remaining) {
      retained.push(text)
      remaining -= text.length
    } else {
      retained.push(text.slice(-remaining).replace(/^[\uDC00-\uDFFF]/u, ''))
      remaining = 0
    }
  }
  retained.reverse()
  retained[0] = `${TOOL_CARD_TRUNCATION_MARKER}${retained[0] ?? ''}`
  return retained.map(text => ({ type: 'content', content: { type: 'text', text } }))
}

function mergeCardMeta(
  base: Record<string, unknown> | undefined,
  mcpIdentity: McpToolIdentity | undefined,
): Record<string, unknown> | undefined {
  if (mcpIdentity === undefined) return base
  return { ...base, serverId: mcpIdentity.serverId, toolName: mcpIdentity.toolName }
}

function parseArguments(value: string): unknown {
  try {
    return value.length === 0 ? {} : JSON.parse(value)
  } catch {
    return value
  }
}

function displayTitle(title: string, rawPath: string | undefined, cwd: string | undefined): string {
  if (rawPath === undefined || cwd === undefined || !isAbsolute(rawPath) || !isAbsolute(cwd)) return title
  const displayPath = relative(cwd, rawPath)
  if (displayPath.length === 0 || displayPath === '..' || displayPath.startsWith(`..${sep}`)) return title
  return title.split(rawPath).join(displayPath)
}

function terminalCwd(viewCwd: string | undefined, sessionCwd: string | undefined): string | undefined {
  if (viewCwd === undefined) return sessionCwd
  if (isAbsolute(viewCwd)) return viewCwd
  return sessionCwd === undefined ? viewCwd : resolve(sessionCwd, viewCwd)
}
