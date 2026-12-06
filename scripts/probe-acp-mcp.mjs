#!/usr/bin/env node
/**
 * Reusable secret-safe live ACP probe for verifying user-patched MCP servers
 * (configured under `- insert:` in `$DSH_HOME/cordis.patch.yml`) on Turn 1
 * without any artificial startup delay.
 *
 * Clones `$DSH_HOME` (default `~/.dsh`) into a temporary directory via rsync
 * (excluding session logs, caches, attachments, and storages), optionally
 * appends an `acp-interactive` provider/model override in that temp copy only,
 * runs a back-to-back stdio NDJSON ACP handshake (`initialize` -> `session/new`
 * with `mcpServers: []` -> `session/prompt`), auto-approves `allow*` permission
 * prompts, prints a secret-redacted summary, and always deletes the temp dir.
 */

import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function parseArgs(argv) {
  const opts = {
    bin: existsSync('/usr/local/bin/dsh-acp-interactive')
      ? '/usr/local/bin/dsh-acp-interactive'
      : resolve('lib/bin.js'),
    sourceHome: process.env.DSH_HOME || join(homedir(), '.dsh'),
    provider: process.env.DSH_PROBE_PROVIDER || '',
    model: process.env.DSH_PROBE_MODEL || '',
    cwd: '/tmp',
    timeoutMs: 90_000,
    expectTool: process.env.DSH_PROBE_EXPECT_TOOL || '',
    prompt: process.env.DSH_PROBE_PROMPT || 'List all currently available MCP tools (prefixed with mcp__).',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--bin' && next) { opts.bin = next; i += 1 }
    else if (arg === '--home' && next) { opts.sourceHome = next; i += 1 }
    else if (arg === '--provider' && next) { opts.provider = next; i += 1 }
    else if (arg === '--model' && next) { opts.model = next; i += 1 }
    else if (arg === '--cwd' && next) { opts.cwd = next; i += 1 }
    else if (arg === '--timeout' && next) { opts.timeoutMs = Number(next); i += 1 }
    else if (arg === '--expect-tool' && next) { opts.expectTool = next; i += 1 }
    else if (arg === '--prompt' && next) { opts.prompt = next; i += 1 }
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/probe-acp-mcp.mjs [--bin <path>] [--home <dsh-home>] [--provider <id>] [--model <id>] [--cwd <dir>] [--timeout <ms>] [--expect-tool <name>] [--prompt <text>]')
      process.exit(0)
    }
  }
  return opts
}

function redactSecrets(text) {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <REDACTED>')
    .replace(/(Authorization["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1<REDACTED>')
}

const opts = parseArgs(process.argv.slice(2))
const tempHome = mkdtempSync(join(tmpdir(), 'dsh-acp-mcp-probe-'))

try {
  execFileSync('rsync', [
    '-a',
    '--exclude=sessions',
    '--exclude=acp-sessions',
    '--exclude=cache',
    '--exclude=attachments',
    '--exclude=storages',
    `${opts.sourceHome.replace(/\/+$/, '')}/`,
    `${tempHome}/`,
  ])

  if (opts.provider && opts.model) {
    const patchPath = join(tempHome, 'cordis.patch.yml')
    const override = [
      '',
      '- id: acp-interactive',
      '  config:',
      `    provider: ${JSON.stringify(opts.provider)}`,
      `    model: ${JSON.stringify(opts.model)}`,
      '',
    ].join('\n')
    appendFileSync(patchPath, override, 'utf8')
  }

  const isJsEntry = opts.bin.endsWith('.js') || opts.bin.endsWith('.mjs')
  const cmd = isJsEntry ? process.execPath : opts.bin
  const args = isJsEntry ? [opts.bin] : []

  const t0 = Date.now()
  const child = spawn(cmd, args, {
    env: { ...process.env, DSH_HOME: tempHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })

  let buffer = ''
  const pending = new Map()
  const updates = []
  const permissions = []

  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8')
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line.length === 0) continue
      const message = JSON.parse(line)
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message)
        pending.delete(message.id)
      } else if (message.method === 'session/request_permission') {
        const allow = message.params?.options?.find(option => String(option.kind).includes('allow'))
        permissions.push({ id: message.id, optionId: allow?.optionId ?? null })
        const outcome = allow
          ? { outcome: 'selected', optionId: allow.optionId }
          : { outcome: 'cancelled' }
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { outcome } })}\n`)
      } else if (message.method === 'session/update') {
        updates.push(message.params.update)
      }
    }
  })

  let nextId = 1
  const request = (method, params) => new Promise((resolveReq, rejectReq) => {
    const id = nextId++
    const timer = setTimeout(() => {
      pending.delete(id)
      rejectReq(new Error(`ACP request timed out after ${opts.timeoutMs}ms: ${method}`))
    }, opts.timeoutMs)
    pending.set(id, response => {
      clearTimeout(timer)
      resolveReq(response)
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })

  try {
    const init = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    const initMs = Date.now() - t0
    if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`)

    const session = await request('session/new', { cwd: opts.cwd, mcpServers: [] })
    const sessionMs = Date.now() - t0
    if (session.error) throw new Error(`session/new failed: ${JSON.stringify(session.error)}`)

    const promptRes = await request('session/prompt', {
      sessionId: session.result.sessionId,
      prompt: [{ type: 'text', text: opts.prompt }],
    })
    const promptMs = Date.now() - t0
    if (promptRes.error) throw new Error(`session/prompt failed: ${JSON.stringify(promptRes.error)}`)

    const toolCalls = updates.filter(u => u.sessionUpdate === 'tool_call')
    const toolUpdates = updates.filter(u => u.sessionUpdate === 'tool_call_update')
    const text = updates
      .filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text')
      .map(u => u.content.text)
      .join('')

    const matchedTool = opts.expectTool
      ? toolCalls.some(u => String(u.title ?? '').includes(opts.expectTool))
      : undefined
    const summary = {
      bin: opts.bin,
      agentInfo: init.result?.agentInfo,
      timingsMs: { initialize: initMs, sessionNew: sessionMs, promptDone: promptMs },
      stopReason: promptRes.result?.stopReason,
      permissionApprovals: permissions.length,
      toolCallTitles: toolCalls.map(u => u.title),
      toolUpdateStatuses: toolUpdates.map(u => ({ toolCallId: u.toolCallId, status: u.status })),
      ...(opts.expectTool ? { expectTool: opts.expectTool, matchedTool } : {}),
    }

    console.log(JSON.stringify(summary, null, 2))
    console.log('\n--- AGENT RESPONSE ---\n' + redactSecrets(text.trim()))
    const safeStderr = redactSecrets(stderr.trim())
    if (safeStderr.length > 0) {
      console.error('\n--- STDERR (redacted) ---\n' + safeStderr)
    }

    if (opts.expectTool && !matchedTool) {
      process.exitCode = 1
    }
  } finally {
    child.stdin.end()
    await Promise.race([
      new Promise(resolveClose => child.once('close', resolveClose)),
      new Promise(resolveWait => setTimeout(() => {
        child.kill('SIGTERM')
        resolveWait()
      }, 3_000)),
    ])
  }
} finally {
  rmSync(tempHome, { recursive: true, force: true })
}
