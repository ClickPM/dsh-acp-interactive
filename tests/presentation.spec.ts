import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolCallView, ToolDefinition, ToolResultView } from '@deepseek-ai/dsh-tools'
import {
  boundToolCardText,
  MAX_TOOL_CARD_TEXT_CHARS,
  projectContent,
  projectToolCall,
  projectToolResult,
  TOOL_CARD_TRUNCATION_MARKER,
  ToolPresenter,
} from '../src/presentation.js'

const agent = {} as Agent
const text = (value: string): ContentBlock[] => [{ type: 'text', text: value }]

// Title shortening and cwd resolution use node:path, so fixtures must be
// absolute in the running platform's flavor rather than hardcoded Windows paths.
const root = process.platform === 'win32' ? 'C:\\' : '/'
const work = join(root, 'work')
const source = join(work, 'src', 'a.js')
const sourceDisplay = join('src', 'a.js')
const workFile = join(work, 'a.js')
const other = join(root, 'other', 'a.js')
const absolute = join(root, 'absolute')

function registry(definition: Partial<ToolDefinition>) {
  return {
    get: () => definition as ToolDefinition,
  }
}

describe('interactive ACP tool presentation', () => {
  it('uses tool-owned diff intent and retains the real path for follow-along', () => {
    const presenter = new ToolPresenter(registry({
      presentCall: () => ({
        card: 'diff',
        title: `Edit ${source}`,
        diffs: [{ path: source, oldText: 'old', newText: 'new' }],
        locations: [{ path: source }],
      }),
    }), () => {}, agent)
    const view = presenter.call('c1', 'edit', '{}')
    expect(projectToolCall('c1', view, { enabled: false, cwd: work })).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      kind: 'edit',
      locations: [{ path: source }],
      content: [{ type: 'diff', path: source, oldText: 'old', newText: 'new' }],
    })
  })

  it('maps terminal output to the Zed extension or a console fallback', () => {
    const result = { card: 'terminal' as const, output: 'ok\n', exitCode: 0 }
    expect(projectToolResult('t1', result, false, { enabled: true, cwd: '/work' })).toMatchObject({
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      _meta: {
        terminal_output: { terminal_id: 't1', data: 'ok\n' },
        terminal_exit: { terminal_id: 't1', exit_code: 0 },
      },
    })
    expect(projectToolResult('t1', result, false, { enabled: false, cwd: '/work' })).toMatchObject({
      content: [{ type: 'content', content: { type: 'text', text: '```console\nok\n```' } }],
    })
  })

  it('contains a faulty tool presenter and falls back to raw arguments', () => {
    const diagnostics: string[] = []
    const presenter = new ToolPresenter(registry({
      presentCall: () => { throw new Error('bad card') },
    }), (message) => { diagnostics.push(message) }, agent)
    expect(presenter.call('c1', 'custom', '{"x":1}')).toEqual({
      card: 'generic',
      title: 'custom',
      kind: 'other',
      rawInput: { x: 1 },
    })
    expect(diagnostics[0]).toContain('bad card')
  })

  it('parses call arguments and falls back when no call presenter exists', () => {
    const presenter = new ToolPresenter(registry({}), () => {}, agent)
    expect(presenter.call('empty', 'plain', '')).toMatchObject({ rawInput: {} })
    expect(presenter.call('json', 'plain', '{"x":1}')).toMatchObject({ rawInput: { x: 1 } })
    expect(presenter.call('raw', 'plain', '{')).toMatchObject({ rawInput: '{' })
  })

  it('contains result presenter failures and preserves raw fallback content', () => {
    const diagnostics: string[] = []
    const throwing = new ToolPresenter(registry({
      presentResult: () => { throw new Error('bad result card') },
    }), message => diagnostics.push(message), agent)
    throwing.call('throw', 'custom', '{}')
    expect(throwing.result('throw', text('raw'), true, { source: 'tool' })).toEqual({
      card: 'generic',
      content: text('raw'),
    })
    expect(diagnostics[0]).toContain('bad result card')

    const absent = new ToolPresenter(registry({}), () => {}, agent)
    expect(absent.result('missing', text('orphan'), false)).toEqual({ card: 'generic', content: text('orphan') })
    absent.call('known', 'custom', '{}')
    expect(absent.result('known', text('known raw'), false)).toEqual({ card: 'generic', content: text('known raw') })
  })

  it('normalizes unsupported and incomplete result intents', () => {
    let nextResult: ToolResultView = { card: 'generic' }
    const presenter = new ToolPresenter(registry({
      presentCall: () => ({ card: 'generic', title: 'call' }),
      presentResult: (_args, result) => {
        expect(result.meta).toEqual({ persisted: true })
        return nextResult
      },
    }), () => {}, agent)
    const resolve = (id: string): ToolResultView => {
      presenter.call(id, 'custom', '{}')
      return presenter.result(id, text('raw'), false, { persisted: true })
    }

    expect(resolve('generic')).toEqual({ card: 'generic', content: text('raw') })
    nextResult = { card: 'read', path: 'a.js', offset: 4, lines: [], totalLines: 0 }
    expect(resolve('read')).toMatchObject({ card: 'read', content: text('raw') })
    nextResult = { card: 'search', shape: 'paths', title: 'Search', paths: [], truncated: false, total: 0 }
    expect(resolve('search')).toEqual({ card: 'generic', title: 'Search', content: text('raw') })
    nextResult = { card: 'web', kind: 'fetch', url: 'https://example.test', statusCode: 200, truncated: false }
    expect(resolve('web')).toEqual({ card: 'generic', content: text('raw') })
    nextResult = { card: 'diff', title: 'Applied', diffs: [] }
    expect(resolve('diff')).toEqual(nextResult)
  })

  it('rejects a result-only terminal intent and accepts a matching terminal pair', () => {
    let callView: ToolCallView = { card: 'generic', title: 'call' }
    const presenter = new ToolPresenter(registry({
      presentCall: () => callView,
      presentResult: () => ({ card: 'terminal', output: 'ok' }),
    }), () => {}, agent)
    presenter.call('generic', 'custom', '{}')
    expect(presenter.result('generic', text('raw'), false)).toEqual({ card: 'generic', content: text('raw') })
    callView = { card: 'terminal', title: 'echo ok' }
    presenter.call('terminal', 'custom', '{}')
    expect(presenter.result('terminal', text('raw'), false)).toEqual({ card: 'terminal', output: 'ok' })
  })

  it('projects complete and minimal generic calls', () => {
    expect(projectToolCall('g1', {
      card: 'generic',
      title: `Read ${source}`,
      kind: 'read',
      rawInput: { path: 'a.js' },
      content: [...text('pending'), { type: 'reasoning', text: 'hidden' }],
      locations: [{ path: source, line: 2 }],
    }, { enabled: false, cwd: work })).toEqual({
      sessionUpdate: 'tool_call',
      toolCallId: 'g1',
      title: `Read ${sourceDisplay}`,
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: 'a.js' },
      content: [{ type: 'content', content: { type: 'text', text: 'pending' } }],
      locations: [{ path: source, line: 2 }],
    })
    expect(projectToolCall('g2', { card: 'generic', title: 'Plain' }, { enabled: false, cwd: undefined }))
      .toEqual({
        sessionUpdate: 'tool_call', toolCallId: 'g2', title: 'Plain', kind: 'other', status: 'in_progress',
      })
  })

  it('projects minimal diff calls and keeps titles for paths outside the workspace', () => {
    expect(projectToolCall('d1', {
      card: 'diff', title: `Edit ${other}`, diffs: [],
    }, { enabled: false, cwd: work })).toEqual({
      sessionUpdate: 'tool_call',
      toolCallId: 'd1',
      title: `Edit ${other}`,
      kind: 'edit',
      status: 'in_progress',
    })
    expect(projectToolCall('d2', {
      card: 'diff', title: 'Edit a.js', diffs: [{ path: 'a.js', oldText: null, newText: 'new' }], locations: [],
    }, { enabled: false, cwd: work })).toMatchObject({
      content: [{ type: 'diff', path: 'a.js', oldText: null, newText: 'new' }],
      locations: [],
    })
  })

  it('projects terminal call capability, descriptions, and cwd resolution', () => {
    expect(projectToolCall('t1', {
      card: 'terminal', title: 'pnpm test', description: 'Run tests', cwd: 'packages/acp',
    }, { enabled: true, cwd: work })).toMatchObject({
      content: [
        { type: 'content', content: { type: 'text', text: 'Run tests' } },
        { type: 'terminal', terminalId: 't1' },
      ],
      _meta: { terminal_info: { terminal_id: 't1', cwd: join(work, 'packages', 'acp') } },
    })
    expect(projectToolCall('t2', {
      card: 'terminal', title: 'pwd', cwd: absolute,
    }, { enabled: true, cwd: work })).toMatchObject({
      content: [{ type: 'terminal', terminalId: 't2' }],
      _meta: { terminal_info: { cwd: absolute } },
    })
    expect(projectToolCall('t3', {
      card: 'terminal', title: 'pwd', cwd: 'relative',
    }, { enabled: true, cwd: undefined })).toMatchObject({
      _meta: { terminal_info: { cwd: 'relative' } },
    })
    expect(projectToolCall('t4', {
      card: 'terminal', title: 'pwd',
    }, { enabled: false, cwd: work })).not.toHaveProperty('content')
    expect(projectToolCall('t5', {
      card: 'terminal', title: 'pwd',
    }, { enabled: true, cwd: work })).toMatchObject({
      _meta: { terminal_info: { cwd: work } },
    })
  })

  it('sends structured command fields and unfenced output when the client reads them', () => {
    const structured = { enabled: false, cwd: work, structuredCommands: true }
    expect(projectToolCall('t1', {
      card: 'terminal', title: 'pnpm test', description: 'Run tests',
    }, structured)).toMatchObject({
      kind: 'execute',
      rawInput: { command: 'pnpm test', description: 'Run tests' },
      content: [{ type: 'content', content: { type: 'text', text: 'Run tests' } }],
    })
    expect(projectToolCall('t2', { card: 'terminal', title: 'pwd' }, structured))
      .toMatchObject({ rawInput: { command: 'pwd' } })
    expect(projectToolCall('t3', {
      card: 'terminal', title: 'pwd', description: 'Show directory',
    }, { enabled: false, cwd: work })).toMatchObject({ rawInput: 'pwd' })

    // A background launch keeps its generic card; only an execute command string becomes structured.
    expect(projectToolCall('bg', {
      card: 'generic', title: 'npm run dev', kind: 'execute', rawInput: 'npm run dev', content: text('Start server'),
    }, structured)).toMatchObject({ kind: 'execute', rawInput: { command: 'npm run dev' } })
    expect(projectToolCall('bg-zed', {
      card: 'generic', title: 'npm run dev', kind: 'execute', rawInput: 'npm run dev',
    }, { enabled: false, cwd: work })).toMatchObject({ rawInput: 'npm run dev' })
    expect(projectToolCall('obj', {
      card: 'generic', title: 'search', kind: 'execute', rawInput: { q: 'acp' },
    }, structured)).toMatchObject({ rawInput: { q: 'acp' } })
    expect(projectToolCall('str', {
      card: 'generic', title: 'note', kind: 'other', rawInput: 'free text',
    }, structured)).toMatchObject({ rawInput: 'free text' })

    expect(projectToolResult('t1', { card: 'terminal', output: 'ok\n', exitCode: 2 }, true, structured)).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
      rawOutput: { output: 'ok', exitCode: 2 },
    })
    const killed = projectToolResult('t2', { card: 'terminal', signal: 'SIGTERM' }, true, structured)
    expect(killed.rawOutput).toEqual({ output: '' })
    expect(projectToolResult('t3', { card: 'terminal', output: 'ok\n', exitCode: 0 }, false, {
      ...structured, enabled: true,
    })).toMatchObject({
      rawOutput: { output: 'ok\n', exitCode: 0 },
      _meta: { terminal_output: { data: 'ok\n' }, terminal_exit: { exit_code: 0 } },
    })
    const longOutput = `${'A'.repeat(MAX_TOOL_CARD_TEXT_CHARS + 500)}TAIL-ERROR-42`
    const bounded = projectToolResult('t4', { card: 'terminal', output: longOutput, exitCode: 1 }, true, {
      ...structured, maxTextChars: MAX_TOOL_CARD_TEXT_CHARS,
    })
    const boundedText = (bounded.content?.[0] as { content: { text: string } }).content.text
    expect(boundedText.startsWith(TOOL_CARD_TRUNCATION_MARKER)).toBe(true)
    expect(boundedText.endsWith('TAIL-ERROR-42')).toBe(true)
    expect(bounded.rawOutput).toEqual({ output: boundedText, exitCode: 1 })
  })

  it('projects every completed result card and optional field', () => {
    const terminal = { enabled: false, cwd: work }
    expect(projectToolResult('g', { card: 'generic', title: 'Done', content: text('ok') }, true, terminal))
      .toMatchObject({ status: 'failed', title: 'Done', content: [{ type: 'content' }] })
    expect(projectToolResult('g2', { card: 'generic' }, false, terminal)).toEqual({
      sessionUpdate: 'tool_call_update', toolCallId: 'g2', status: 'completed',
    })
    expect(projectToolResult('r', {
      card: 'read', path: 'src/a.js', offset: 3, lines: [], totalLines: 10, content: text('line'),
    }, false, terminal)).toMatchObject({ locations: [{ path: 'src/a.js', line: 3 }], content: [{ type: 'content' }] })
    expect(projectToolResult('s', {
      card: 'search', shape: 'paths', title: 'Found', paths: [], truncated: false, total: 0,
    }, false, terminal)).toMatchObject({ title: 'Found' })
    expect(projectToolResult('w', {
      card: 'web', kind: 'fetch', url: 'https://example.test', statusCode: 200, truncated: false,
    }, false, terminal)).not.toHaveProperty('title')
  })

  it('projects completed diffs with optional title and content', () => {
    expect(projectToolResult('d1', {
      card: 'diff', title: `Edit ${workFile}`, diffs: [{ path: workFile, oldText: 'a', newText: 'b' }],
    }, false, { enabled: false, cwd: work })).toMatchObject({
      title: 'Edit a.js', content: [{ type: 'diff', path: workFile }],
    })
    expect(projectToolResult('d2', { card: 'diff', diffs: [] }, false, { enabled: false, cwd: undefined }))
      .toEqual({ sessionUpdate: 'tool_call_update', toolCallId: 'd2', status: 'completed' })
  })

  it('projects terminal fallbacks, signals, exits, and missing output', () => {
    expect(projectToolResult('signal', {
      card: 'terminal', title: 'Killed', output: 'partial\n', signal: 'SIGTERM',
    }, true, { enabled: true, cwd: undefined })).toMatchObject({
      status: 'failed', title: 'Killed', _meta: { terminal_exit: { signal: 'SIGTERM' } },
    })
    expect(projectToolResult('unknown', { card: 'terminal' }, false, { enabled: true, cwd: undefined }))
      .toEqual({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'unknown',
        status: 'completed',
        _meta: { terminal_output: { terminal_id: 'unknown', data: '' } },
      })
    expect(projectToolResult('plain', { card: 'terminal' }, false, { enabled: false, cwd: undefined }))
      .toMatchObject({ content: [{ type: 'content', content: { type: 'text', text: '```console\n\n```' } }] })
    expect(projectToolResult('plain-title', {
      card: 'terminal', title: 'Done',
    }, false, { enabled: false, cwd: undefined })).toMatchObject({ title: 'Done' })
  })

  it('keeps titles when a path is the workspace or its parent', () => {
    const same: ToolCallView = { card: 'generic', title: `Read ${work}`, locations: [{ path: work }] }
    expect(projectToolCall('same', same, { enabled: false, cwd: work })).toMatchObject({ title: `Read ${work}` })
    const parent: ToolCallView = { card: 'generic', title: `Read ${root}`, locations: [{ path: root }] }
    expect(projectToolCall('parent', parent, { enabled: false, cwd: work })).toMatchObject({ title: `Read ${root}` })
  })

  it('guards closed presentation unions', () => {
    expect(() => projectToolCall('x', { card: 'future' } as never, { enabled: false, cwd: undefined }))
      .toThrow(/ToolCallView.card/)
    expect(() => projectToolResult('x', { card: 'future' } as never, false, { enabled: false, cwd: undefined }))
      .toThrow(/ToolResultView.card/)
  })

  it('attaches verified MCP identity metadata across call and result cards without clobbering existing _meta', () => {
    const presenter = new ToolPresenter(registry({}), () => {}, agent)
    const mcp = { serverId: 'team__docs', toolName: 'search' } as const
    const callView = presenter.call('m1', 'mcp__team__docs__search', '{"q":"acp"}', mcp)
    expect(presenter.identityOf('m1')).toEqual(mcp)
    expect(presenter.identityOf('unknown')).toBeUndefined()

    expect(projectToolCall('m1', callView, { enabled: false, cwd: work }, mcp)).toEqual({
      sessionUpdate: 'tool_call',
      toolCallId: 'm1',
      title: 'mcp__team__docs__search',
      kind: 'other',
      status: 'in_progress',
      rawInput: { q: 'acp' },
      _meta: { serverId: 'team__docs', toolName: 'search' },
    })
    const resultView = presenter.result('m1', text('found'), false)
    expect(presenter.identityOf('m1')).toBeUndefined()
    expect(projectToolResult('m1', resultView, false, { enabled: false, cwd: work }, mcp)).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'm1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'found' } }],
      _meta: { serverId: 'team__docs', toolName: 'search' },
    })

    // Diff and terminal cards merge verified MCP identity without dropping terminal metadata.
    expect(projectToolCall('m-diff', {
      card: 'diff', title: 'Edit a.js', diffs: [{ path: workFile, oldText: 'a', newText: 'b' }],
    }, { enabled: false, cwd: work }, mcp)).toMatchObject({
      _meta: { serverId: 'team__docs', toolName: 'search' },
    })
    expect(projectToolResult('m-diff', {
      card: 'diff', diffs: [{ path: workFile, oldText: 'a', newText: 'b' }],
    }, false, { enabled: false, cwd: work }, mcp)).toMatchObject({
      _meta: { serverId: 'team__docs', toolName: 'search' },
    })
    expect(projectToolCall('m-term-on', {
      card: 'terminal', title: 'run',
    }, { enabled: true, cwd: work }, mcp)).toMatchObject({
      _meta: { terminal_info: { terminal_id: 'm-term-on', cwd: work }, serverId: 'team__docs', toolName: 'search' },
    })
    expect(projectToolResult('m-term-on', {
      card: 'terminal', output: 'ok\n', exitCode: 0,
    }, false, { enabled: true, cwd: work }, mcp)).toMatchObject({
      _meta: {
        terminal_output: { terminal_id: 'm-term-on', data: 'ok\n' },
        terminal_exit: { terminal_id: 'm-term-on', exit_code: 0 },
        serverId: 'team__docs',
        toolName: 'search',
      },
    })
    expect(projectToolResult('m-term-off', {
      card: 'terminal', output: 'ok\n', exitCode: 0,
    }, false, { enabled: false, cwd: work }, mcp)).toMatchObject({
      _meta: { serverId: 'team__docs', toolName: 'search' },
    })
  })

  it('bounds long tool-card logs to their trailing window while preserving surrogate pairs and diffs', () => {
    const short = 'short output'
    expect(boundToolCardText(short)).toBe(short)

    const longLog = `${'A'.repeat(MAX_TOOL_CARD_TEXT_CHARS + 500)}TAIL-ERROR-42`
    const bounded = boundToolCardText(longLog, MAX_TOOL_CARD_TEXT_CHARS)
    expect(bounded.startsWith(TOOL_CARD_TRUNCATION_MARKER)).toBe(true)
    expect(bounded.endsWith('TAIL-ERROR-42')).toBe(true)
    expect(bounded.length).toBe(TOOL_CARD_TRUNCATION_MARKER.length + MAX_TOOL_CARD_TEXT_CHARS)

    // Never leave an orphaned UTF-16 low surrogate at the truncation cut boundary.
    const emoji = '🚀' // 2 UTF-16 code units (\uD83D\uDE80)
    const withSurrogateCut = `${emoji.repeat(4)}END` // length 11; slice(-10) starts on low surrogate
    const surrogateBounded = boundToolCardText(withSurrogateCut, 10)
    expect(surrogateBounded).toBe(`${TOOL_CARD_TRUNCATION_MARKER}${emoji.repeat(3)}END`)

    // Multi-block projection keeps the trailing window across blocks and drops completely elided leading blocks.
    const multi = projectContent([
      { type: 'text', text: 'DROPPED-0' },
      { type: 'text', text: '1234567890' },
      { type: 'text', text: 'ABCDE' },
    ], 8)
    expect(multi).toEqual([
      { type: 'content', content: { type: 'text', text: `${TOOL_CARD_TRUNCATION_MARKER}890` } },
      { type: 'content', content: { type: 'text', text: 'ABCDE' } },
    ])

    expect(boundToolCardText(longLog, 0)).toBe(TOOL_CARD_TRUNCATION_MARKER)
    expect(projectContent([{ type: 'text', text: longLog }], 0)).toEqual([
      { type: 'content', content: { type: 'text', text: TOOL_CARD_TRUNCATION_MARKER } },
    ])

    // Only opted-in previews are bounded. Zed retains its full terminal output.
    const terminalFallback = projectToolResult(
      'big-term-fallback',
      { card: 'terminal', output: `${longLog}\n\n`, exitCode: 1 },
      true,
      { enabled: false, cwd: work, maxTextChars: MAX_TOOL_CARD_TEXT_CHARS },
    )
    const fallbackText = (terminalFallback.content?.[0] as { content: { text: string } }).content.text
    expect(fallbackText.startsWith(`\`\`\`console\n${TOOL_CARD_TRUNCATION_MARKER}`)).toBe(true)
    expect(fallbackText.endsWith('TAIL-ERROR-42\n```')).toBe(true)

    const terminalExt = projectToolResult(
      'big-term-ext',
      { card: 'terminal', output: longLog, exitCode: 1 },
      true,
      { enabled: true, cwd: work },
    )
    const extData = (terminalExt._meta?.terminal_output as { data: string }).data
    expect(extData).toBe(longLog)

    // Diffs remain verbatim so structured diff viewers are never corrupted.
    const bigDiffText = 'x'.repeat(MAX_TOOL_CARD_TEXT_CHARS + 1_000)
    const diffUpdate = projectToolResult(
      'big-diff',
      { card: 'diff', diffs: [{ path: workFile, oldText: 'old', newText: bigDiffText }] },
      false,
      { enabled: false, cwd: work },
    )
    expect((diffUpdate.content?.[0] as { newText: string }).newText).toBe(bigDiffText)
  })
})
