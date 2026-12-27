/**
 * Interactive Agent Client Protocol server for editor-hosted dsh sessions.
 *
 * The plugin projects the durable session stream onto ACP UI updates while the
 * harness retains ownership of model calls, tools, permissions, and teardown.
 * @module dsh-acp-interactive
 */

import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Readable, Writable } from 'node:stream'
import Schema from '@deepseek-ai/schemastery'
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentConnection,
  type AnyMessage,
  type AuthenticateRequest,
  type AvailableCommand,
  type CancelNotification,
  type ClientCapabilities,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type StopReason,
  type Stream,
} from '@agentclientprotocol/sdk'
import {
  installModelSelection,
  type Agent,
  type AgentHandle,
  type AgentStatus,
  type AssistantStreamFrame,
  type ModelSelection,
} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, errorChain, type ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  buildSessionHeader,
  checkSessionLog,
  SessionLogOffset,
  type Session,
  type SessionEvent,
  type SessionId,
  type TurnEndReason,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
// Declaration merges for the plugin-owned events and services projected below.
// `dsh-tool-todo` now owns both the `todo/write` session event and `TodoItem`.
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-compaction-basic'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-tools'
import { isUserInvocable } from '@deepseek-ai/dsh-skill'
import {
  assertRouteCredential,
  assertSessionCredential,
  authMethodsFor,
  waitForCredentialsReady,
} from './auth.js'
import {
  admitPrompt,
  admittedCommandText,
  InteractivePromptError,
  projectImage,
  supportsImageMediaTypes,
} from './content.js'
import { turnEndToStopReason } from './codec.js'
import {
  decodeModelValue,
  decodeReasoningValue,
  hasModelValue,
  hasReasoningValue,
  MODEL_CONFIG_ID,
  PERMISSION_CONFIG_ID,
  REASONING_CONFIG_ID,
  permissionDirectory,
  sessionConfigOptions,
  sessionConfiguration,
  type SessionConfiguration,
  type SessionModelState,
} from './config-options.js'
import { acpQuestionAnswerer } from './elicitation.js'
import {
  currentModeId,
  DEFAULT_MODE_ID,
  PLAN_MODE_ID,
  planModeDirectory,
  sessionModes,
} from './modes.js'
import {
  adaptT3SkillPrompt,
  formatSkillCommandName,
  isT3CodeClient,
} from './t3-skills.js'
import {
  MAX_TOOL_CARD_TEXT_CHARS,
  projectToolCall,
  projectToolResult,
  ToolPresenter,
  type TerminalRendering,
} from './presentation.js'
import {
  EMPTY_SESSION_MCP,
  installSessionMcp,
  mapMcpServers,
  McpConfigError,
  type SessionMcpHandle,
} from './mcp.js'
import { createStartupGate, LOADER_READY_TIMEOUT_MS } from './startup.js'
import { isDelegatedSession, SubagentTracker } from './subagents.js'
import {
  createTurnUsage,
  finalizeTurnUsage,
  projectCompactionUsage,
  projectUsageSample,
  recordTurnUsage,
  type TurnUsageAccumulator,
  type UsageState,
} from './usage.js'

/** Registry id, executable name, and ACP agent name are one identifier. */
const AGENT_NAME = 'dsh-acp-interactive'
const PACKAGE_VERSION = (JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string }).version

export const name = 'acp-interactive'
/** Interactive UI registries; concrete model, skill, and tool providers remain composition choices. */
export const inject = [
  'agents',
  'commands',
  'llm',
  'skills',
  'tools',
  'sessions',
  'sessionData',
  'sessionPersistence',
  'sessionQuery',
]

/** Provider/model defaults for agents created by this ACP server. */
export interface AcpInteractiveConfig {
  /** Provider route for created agents. */
  provider?: string
  /** Model id for created agents. */
  model?: string
  /** Optional ceiling (ms) for awaiting initial Cordis Loader startup tasks. */
  startupReadyTimeoutMs?: number
  /** Runtime-only transport override; production uses stdio. */
  stream?: Stream
}

/** Runtime configuration schema. */
export const Config: Schema<AcpInteractiveConfig> = Schema.object({
  provider: Schema.string(),
  model: Schema.string(),
  startupReadyTimeoutMs: Schema.number().min(0),
})

interface AgentInflight {
  kind: 'agent'
  resolve: (reason: StopReason) => void
  reject: (error: Error) => void
  messageId: string
  turn: number | undefined
  endReason: TurnEndReason | undefined
  agentError: Error | undefined
  cancelRequested: boolean
  cancellationDone: PromiseWithResolvers<void>
  settlementStarted: boolean
  usage: TurnUsageAccumulator
}

interface CommandInflight {
  kind: 'command'
  controller: AbortController
  cancelRequested: boolean
  done: Promise<void>
  finish: () => void
}

interface AdmissionInflight {
  kind: 'admission'
  controller: AbortController
  cancelRequested: boolean
  done: Promise<void>
  finish: () => void
}

/**
 * The model attempt currently streaming for a session. Chunk frames carry only
 * the attempt id, so the turn and step that name the ACP message come from the
 * attempt's start frame.
 */
interface LiveAttempt {
  attemptId: AssistantStreamFrame['attemptId']
  turn: number
  step: number
}

interface SessionRecord {
  readonly sessionId: SessionId
  /** Prepared until a probe becomes a live agent. Metering must read the live log. */
  session: Session
  readonly cwd: string
  readonly mcpConfigs: readonly ReturnType<typeof mapMcpServers>[number][]
  agent: Agent | undefined
  dispose: (() => Promise<void>) | undefined
  materializing: Promise<Agent> | undefined
  pendingSelection: ModelSelection | undefined
  presenter: ToolPresenter | undefined
  terminal: TerminalRendering
  outputTail: Promise<void>
  usage: UsageState
  attempt: LiveAttempt | undefined
  inflight: AgentInflight | CommandInflight | AdmissionInflight | undefined
  closing: Promise<void> | undefined
  configTail: Promise<void>
  configuring: number
  mode: string | undefined
  skillCommands: AvailableCommand[]
  commandCatalogController: AbortController | undefined
  mcp: SessionMcpHandle
}

interface StartOperation {
  controller: AbortController
  done: Promise<void>
  finish: () => void
}

interface SubagentLifecycle {
  /** Drain active child activations below the exact bridge-owned parents. */
  drainDescendants(parents: readonly Agent[]): Promise<void>
  /** Wait until descendants finish and enqueue any parent follow-up work. */
  waitForTreeWork(root: Agent): Promise<boolean>
  /** Interrupt a live descendant without closing subagent admission on the root. */
  interrupt?(targetSessionId: SessionId, authority: { readonly kind: 'ancestor'; readonly agent: Agent }): void
}

type HybridInitializeRequest = InitializeRequest & {
  capabilities?: ClientCapabilities
  info?: { name?: string; title?: string | null; version?: string } | null
}

type CompatNewSessionResponse = NewSessionResponse & { models?: SessionModelState }
type CompatLoadSessionResponse = LoadSessionResponse & { models?: SessionModelState }
type CompatResumeSessionResponse = ResumeSessionResponse & { models?: SessionModelState }

interface BridgeHandlers {
  initialize(params: HybridInitializeRequest): Promise<InitializeResponse>
  authenticate(params: AuthenticateRequest): Promise<void>
  newSession(params: NewSessionRequest, signal: AbortSignal): Promise<CompatNewSessionResponse>
  listSessions(params: ListSessionsRequest, signal: AbortSignal): Promise<ListSessionsResponse>
  loadSession(params: LoadSessionRequest, signal: AbortSignal): Promise<CompatLoadSessionResponse>
  resumeSession(params: ResumeSessionRequest, signal: AbortSignal): Promise<CompatResumeSessionResponse>
  closeSession(params: CloseSessionRequest, signal: AbortSignal): Promise<CloseSessionResponse>
  setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
    signal: AbortSignal,
  ): Promise<SetSessionConfigOptionResponse>
  setSessionMode(params: SetSessionModeRequest, signal: AbortSignal): Promise<SetSessionModeResponse>
  prompt(params: PromptRequest, signal: AbortSignal): Promise<PromptResponse>
  cancel(params: CancelNotification): Promise<void>
}

/**
 * Mount the editor-facing ACP server.
 * @param ctx - Cordis context carrying the agent, command, skill, and tool registries.
 * @param config - provider/model defaults and optional test transport.
 */
export function apply(ctx: Context, config: AcpInteractiveConfig): void {
  const agents = ctx.agents
  const commands = ctx.commands
  const skills = ctx.skills
  const tools = ctx.tools
  const logger = ctx.logger
  const sessions = new Map<SessionId, SessionRecord>()
  const startingSessions = new Map<SessionId, StartOperation>()
  const pendingCommandSnapshots = new Map<SessionId, SessionRecord>()
  const sessionMcp = new WeakMap<Agent, SessionMcpHandle>()
  const delegations = new SubagentTracker(tools, (message) => { logger.warn(message) })
  const startupGate = createStartupGate(
    ctx,
    config.startupReadyTimeoutMs ?? LOADER_READY_TIMEOUT_MS,
    (message) => { logger.warn(message) },
  )
  let closed = false
  let terminalOutputEnabled = false
  let imagePromptEnabled = false
  let elicitationEnabled = false
  let booleanConfigEnabled = false
  let planCardsEnabled = false
  let clientName: string | undefined
  let conn: AgentConnection
  let drainTail = Promise.resolve()

  const assertOpen = (): void => {
    if (closed) throw internalError('the interactive ACP bridge has been disposed')
  }

  /**
   * Canonicalize a workspace directory through the execution-world filesystem when mounted,
   * matching `SessionHeader.cwd` so working-directory records compare lexically.
   */
  const canonicalCwd = async (dir: string, signal: AbortSignal): Promise<string> => {
    const fs = ctx.get('fs')
    return fs === undefined ? dir : fs.processPath(await fs.resolve(dir, { signal }))
  }

  const requireSession = (sessionId: SessionId): SessionRecord => {
    const record = sessions.get(sessionId)
    if (record === undefined) throw invalidParams(`unknown session: ${sessionId}`)
    if (record.closing !== undefined) throw invalidParams(`session is closing: ${sessionId}`)
    return record
  }

  const ownedRecord = (agent: Agent): SessionRecord | undefined => {
    const record = sessions.get(agent.session.id)
    return record?.agent === agent ? record : undefined
  }

  const notify = (record: SessionRecord, update: SessionNotification['update']): void => {
    const delivery = record.outputTail.then(() => conn.client.notify(
      methods.client.session.update,
      { sessionId: record.sessionId, update },
    ))
    /* v8 ignore start -- The SDK contains notification transport failures; this protects alternate Stream implementations. */
    record.outputTail = delivery.catch((error: unknown) => {
      logger.warn(`acp-interactive: session/update failed: ${String(error)}`)
    })
    /* v8 ignore stop */
  }

  const notifyImage = (
    record: SessionRecord,
    sessionUpdate: 'agent_message_chunk' | 'user_message_chunk',
    block: Extract<ContentBlock, { type: 'image' }>,
    messageId: string,
  ): void => {
    const delivery = record.outputTail.then(async () => {
      const content = await projectImage(ctx, block.attachment)
      await conn.client.notify(methods.client.session.update, {
        sessionId: record.sessionId,
        update: { sessionUpdate, content, messageId },
      })
    })
    record.outputTail = delivery.catch((error: unknown) => {
      logger.warn(`acp-interactive: image projection failed: ${errorChain(error)}`)
    })
  }

  const availableCommands = (record: SessionRecord): AvailableCommand[] => {
    const t3Client = isT3CodeClient(clientName)
    const commandEntries = commands.list(record.agent as Agent).map(command => ({
      name: command.name,
      description: command.description,
      ...command.input === undefined ? {} : { input: { hint: command.input.hint } },
    }))
    const commandNames = new Set(commandEntries.map(command => command.name))
    const skillEntries = record.skillCommands
      .filter(skill => !commandNames.has(skill.name))
      .map(skill => ({
        name: formatSkillCommandName(skill.name, t3Client),
        description: skill.description,
      }))
    return [...commandEntries, ...skillEntries]
      // Names are unique after command precedence removes collisions.
      .sort((left, right) => left.name < right.name ? -1 : 1)
  }

  const notifyCommands = (record: SessionRecord): void => {
    notify(record, {
      sessionUpdate: 'available_commands_update',
      availableCommands: availableCommands(record),
    })
  }

  const listSkillCommands = async (record: SessionRecord, signal: AbortSignal): Promise<AvailableCommand[] | undefined> => {
    const snapshot = await skills.snapshot({
      cwd: record.cwd,
      scope: record.agent,
      signal,
    })
    if (!snapshot.complete) return undefined
    return snapshot.skills.filter(isUserInvocable).map(skill => ({
      name: skill.name,
      description: skill.description,
    }))
  }

  const refreshCommands = async (record: SessionRecord): Promise<void> => {
    record.commandCatalogController?.abort(new Error('ACP command catalog refresh replaced'))
    const controller = new AbortController()
    record.commandCatalogController = controller
    try {
      const skillCommands = await listSkillCommands(record, controller.signal)
      if (skillCommands !== undefined) record.skillCommands = skillCommands
    } catch (error: unknown) {
      if (controller.signal.aborted) return
      logger.warn(`acp-interactive: command catalog refresh failed: ${errorChain(error)}`)
    } finally {
      if (record.commandCatalogController === controller) record.commandCatalogController = undefined
    }
    if (sessions.get(record.sessionId) !== record || record.closing !== undefined) return
    notifyCommands(record)
  }

  const installSessionSetup = (
    mcpConfigs: readonly ReturnType<typeof mapMcpServers>[number][],
    signal: AbortSignal,
  ) => async (agentCtx: Context, agent: Agent): Promise<void> => {
    installModelSelection(agentCtx)
    const mcp = await installSessionMcp(agentCtx, mcpConfigs, signal)
    sessionMcp.set(agent, mcp)
  }

  const validateMcpServers = (servers: readonly McpServer[], cwd: string): ReturnType<typeof mapMcpServers> => {
    try {
      return mapMcpServers(servers, cwd)
    } catch (error: unknown) {
      // mapMcpServers owns this validation boundary and throws only McpConfigError.
      throw invalidParams((error as McpConfigError).message)
    }
  }

  const makePresenter = (agent: Agent): ToolPresenter => (
    new ToolPresenter(tools, (message) => { logger.warn(message) }, agent)
  )

  const terminalRendering = (cwd: string | undefined): TerminalRendering => ({
    cwd,
    enabled: terminalOutputEnabled,
    maxTextChars: isT3CodeClient(clientName) ? MAX_TOOL_CARD_TEXT_CHARS : Infinity,
    structuredCommands: isT3CodeClient(clientName),
  })

  const makeRecord = (
    handle: AgentHandle,
    cwd: string,
    mcpConfigs: readonly ReturnType<typeof mapMcpServers>[number][],
  ): SessionRecord => ({
    sessionId: handle.agent.session.id,
    session: handle.agent.session,
    cwd,
    mcpConfigs,
    agent: handle.agent,
    dispose: () => handle.dispose(),
    materializing: undefined,
    pendingSelection: undefined,
    presenter: makePresenter(handle.agent),
    terminal: terminalRendering(handle.agent.session.header.cwd),
    outputTail: Promise.resolve(),
    usage: { size: undefined, used: 0, lastSample: undefined },
    attempt: undefined,
    inflight: undefined,
    closing: undefined,
    configTail: Promise.resolve(),
    configuring: 0,
    mode: undefined,
    skillCommands: [],
    commandCatalogController: undefined,
    mcp: sessionMcp.get(handle.agent) as SessionMcpHandle,
  })

  const makeProbeRecord = (
    session: Session,
    cwd: string,
    mcpConfigs: readonly ReturnType<typeof mapMcpServers>[number][],
  ): SessionRecord => ({
    sessionId: session.id,
    session,
    cwd,
    mcpConfigs,
    agent: undefined,
    dispose: undefined,
    materializing: undefined,
    pendingSelection: undefined,
    presenter: undefined,
    terminal: terminalRendering(cwd),
    outputTail: Promise.resolve(),
    usage: { size: undefined, used: 0, lastSample: undefined },
    attempt: undefined,
    inflight: undefined,
    closing: undefined,
    configTail: Promise.resolve(),
    configuring: 0,
    mode: undefined,
    skillCommands: [],
    commandCatalogController: undefined,
    mcp: EMPTY_SESSION_MCP,
  })

  const currentSelection = (record: SessionRecord): ModelSelection | undefined => (
    record.pendingSelection ?? record.agent?.model.current() ?? fallbackSelection(config)
  )

  const applyModelSelection = (record: SessionRecord, selection: ModelSelection): void => {
    if (record.agent === undefined) {
      record.pendingSelection = selection
      return
    }
    record.agent.model.select(selection)
    record.pendingSelection = undefined
  }

  // Own the live handle before the first durable selection. If the append fails,
  // a retry reuses that handle and close can still release it.
  const selectedAgent = (record: SessionRecord, agent: Agent): Agent => {
    if (record.pendingSelection !== undefined) applyModelSelection(record, record.pendingSelection)
    return agent
  }

  const filterConfigOptions = (options: SessionConfigOption[]): SessionConfigOption[] => (
    booleanConfigEnabled ? options : options.filter(option => option.type !== 'boolean')
  )

  const configOptions = async (record: SessionRecord, signal?: AbortSignal): Promise<SessionConfigOption[]> => {
    await waitForCredentialsReady(ctx, signal)
    return filterConfigOptions(await sessionConfigOptions(
      ctx,
      record.agent ?? record.session,
      currentSelection(record),
    ))
  }

  const sessionSetupConfig = async (
    record: SessionRecord,
    signal?: AbortSignal,
  ): Promise<SessionConfiguration> => {
    await waitForCredentialsReady(ctx, signal)
    const setup = await sessionConfiguration(
      ctx,
      record.agent ?? record.session,
      currentSelection(record),
      isT3CodeClient(clientName),
    )
    return {
      ...setup,
      configOptions: filterConfigOptions(setup.configOptions),
    }
  }

  const sessionSetupResponse = (
    setup: SessionConfiguration,
    modes: SessionModeState | undefined,
  ): CompatLoadSessionResponse => ({
    configOptions: setup.configOptions,
    ...setup.models === undefined ? {} : { models: setup.models },
    ...modes === undefined ? {} : { modes },
  })

  const modeState = (record: SessionRecord): SessionModeState | undefined => {
    const modes = sessionModes(ctx, record.agent ?? record.session)
    if (modes !== undefined) record.mode = modes.currentModeId
    return modes
  }

  const notifyMode = (record: SessionRecord, currentModeId: string): void => {
    if (record.mode === currentModeId) return
    record.mode = currentModeId
    notify(record, { sessionUpdate: 'current_mode_update', currentModeId })
  }

  const syncMode = (record: SessionRecord): void => {
    const current = currentModeId(ctx, record.agent as Agent)
    if (current !== undefined) notifyMode(record, current)
  }

  const queueConfig = <T>(record: SessionRecord, operation: () => Promise<T>): Promise<T> => {
    const result = record.configTail.then(operation)
    record.configTail = result.then(() => undefined, () => undefined)
    return result
  }

  const notifyConfigOptions = (record: SessionRecord): void => {
    void queueConfig(record, async () => {
      const options = await configOptions(record)
      notify(record, { sessionUpdate: 'config_option_update', configOptions: options })
    }).catch((error: unknown) => {
      logger.warn(`acp-interactive: config option refresh failed: ${errorChain(error)}`)
    })
  }

  const serializeConfig = <T>(record: SessionRecord, operation: () => Promise<T>): Promise<T> => {
    record.configuring += 1
    return queueConfig(record, operation).finally(() => {
      record.configuring -= 1
    })
  }

  const drainDescendants = (parents: readonly Agent[]): Promise<void> => {
    const subagents = ctx.get('subagents') as SubagentLifecycle | undefined
    if (subagents === undefined || parents.length === 0) return Promise.resolve()
    const drain = drainTail.then(() => subagents.drainDescendants(parents))
    drainTail = drain.catch((error: unknown) => {
      logger.warn(`acp-interactive: subagent teardown failed: ${String(error)}`)
    })
    return drainTail
  }

  const interruptDescendants = (agent: Agent): void => {
    const subagents = ctx.get('subagents') as SubagentLifecycle | undefined
    if (subagents?.interrupt === undefined) return
    for (const childId of delegations.activeChildIds(agent)) {
      subagents.interrupt(childId, { kind: 'ancestor', agent })
    }
  }

  const waitForCancelledDescendants = async (
    agent: Agent,
    teardownDrain?: Promise<void>,
  ): Promise<void> => {
    if (teardownDrain !== undefined) {
      await teardownDrain
      await agent.whenIdle()
      return
    }
    const subagents = ctx.get('subagents') as SubagentLifecycle | undefined
    if (subagents?.interrupt !== undefined) {
      // Only Harness can see admissions in progress, parked inboxes and
      // children whose parent card was already closed. Card order cannot
      // decide when cancellation has finished.
      try {
        await subagents.waitForTreeWork(agent)
      } catch (error: unknown) {
        logger.warn(`acp-interactive: subagent cancellation wait failed: ${errorChain(error)}`)
      }
      await agent.whenIdle()
    }
  }

  const cancelAgentPrompt = (record: SessionRecord, inflight: AgentInflight, teardown: boolean): void => {
    const agent = record.agent as Agent
    const firstCancellation = !inflight.cancelRequested
    inflight.cancelRequested = true
    settleAfterQuiescence(record, inflight)
    agent.cancel({ kind: 'user' })
    const teardownDrain = teardown ? drainDescendants([agent]) : undefined
    if (!teardown) interruptDescendants(agent)
    if (firstCancellation) {
      const done = inflight.cancellationDone
      void agent.whenIdle()
        .then(() => waitForCancelledDescendants(agent, teardownDrain))
        .then(() => record.outputTail)
        .then(() => { done.resolve() })
    }
  }

  const cancelRecord = (record: SessionRecord, reason: Error): void => {
    record.commandCatalogController?.abort(reason)
    const inflight = record.inflight
    if (inflight?.kind === 'admission' || inflight?.kind === 'command') {
      inflight.cancelRequested = true
      inflight.controller.abort(reason)
    } else if (inflight?.kind === 'agent') {
      cancelAgentPrompt(record, inflight, true)
      return
    }
    if (record.agent !== undefined) {
      record.agent.cancel({ kind: 'user' })
    }
  }

  const awaitRecordIdle = async (record: SessionRecord): Promise<void> => {
    const inflight = record.inflight
    if (inflight?.kind === 'admission' || inflight?.kind === 'command') await inflight.done
    if (record.agent !== undefined) await record.agent.whenIdle()
    await record.configTail
    await record.outputTail
  }

  const closeRecord = (record: SessionRecord): Promise<void> => {
    if (record.closing !== undefined) return record.closing
    const sessionId = record.sessionId
    record.closing = (async () => {
      cancelRecord(record, new Error('ACP session closed'))
      await awaitRecordIdle(record)
      if (record.agent !== undefined) {
        await drainDescendants([record.agent])
        let checkpointError: unknown
        try {
          await ctx.sessions.flush(record.agent.session)
        } catch (error: unknown) {
          checkpointError = error
        }
        await disposeRecord(record)
        if (checkpointError !== undefined) throw checkpointError
      }
    })().finally(() => {
      /* v8 ignore next -- the exact record stays mapped until this owner finishes closing it. */
      if (sessions.get(sessionId) === record) sessions.delete(sessionId)
      /* v8 ignore next -- an outbound session response normally clears this before a client can close it. */
      if (pendingCommandSnapshots.get(sessionId) === record) pendingCommandSnapshots.delete(sessionId)
    })
    return record.closing
  }

  const materializeProbeRecord = (record: SessionRecord, signal: AbortSignal): Promise<Agent> => {
    if (record.agent !== undefined) return Promise.resolve(selectedAgent(record, record.agent))
    /* v8 ignore next -- concurrent probe requests serialize behind the first creation attempt. */
    if (record.materializing !== undefined) return record.materializing
    const settled = Promise.withResolvers<void>()
    const start: StartOperation = {
      controller: new AbortController(),
      done: settled.promise,
      finish: () => { settled.resolve() },
    }
    startingSessions.set(record.sessionId, start)
    const run = (async (): Promise<Agent> => {
      try {
        const operationSignal = AbortSignal.any([start.controller.signal, signal])
        let handle: AgentHandle
        try {
          await startupGate.wait(operationSignal)
          handle = await agents.create({
            sessionId: record.sessionId,
            meta: { cwd: record.cwd },
            agentOptions: agentOptions(config),
            signal: operationSignal,
            setup: installSessionSetup(record.mcpConfigs, operationSignal),
          })
        } catch (error: unknown) {
          signal.throwIfAborted()
          throw internalError(`session creation failed: ${errorChain(error)}`)
        }
        /* v8 ignore next 4 -- a real close can race the asynchronous agent factory. */
        if (closed || record.closing !== undefined || operationSignal.aborted) {
          await handle.dispose()
          operationSignal.throwIfAborted()
          throw internalError('connection closed during session materialization')
        }
        record.agent = handle.agent
        record.session = handle.agent.session
        record.dispose = () => handle.dispose()
        record.presenter = makePresenter(handle.agent)
        record.mcp = sessionMcp.get(handle.agent) as SessionMcpHandle
        return selectedAgent(record, handle.agent)
      } finally {
        /* v8 ignore next -- this exact operation owns the map entry until its finally block. */
        if (startingSessions.get(record.sessionId) === start) startingSessions.delete(record.sessionId)
        record.materializing = undefined
        start.finish()
      }
    })()
    record.materializing = run
    return run
  }

  const resumeRecord = async (
    params: LoadSessionRequest | ResumeSessionRequest,
    replay: boolean,
    signal: AbortSignal,
  ): Promise<{ record: SessionRecord; events: readonly SessionEvent[] }> => {
    assertOpen()
    signal.throwIfAborted()
    validateRestoredSessionParams(params)
    const cwd = await canonicalCwd(params.cwd, signal)
    const mcpConfigs = validateMcpServers(params.mcpServers ?? [], cwd)
    const sessionId = brandString<SessionId>(params.sessionId)
    if (sessions.has(sessionId) || startingSessions.has(sessionId)) {
      throw invalidParams(`session is already active in this ACP connection: ${sessionId}`)
    }
    if (agents.get(sessionId) !== undefined) {
      throw invalidParams(`session is already active outside this ACP connection: ${sessionId}`)
    }

    const settled = Promise.withResolvers<void>()
    const start: StartOperation = {
      controller: new AbortController(),
      done: settled.promise,
      finish: () => { settled.resolve() },
    }
    startingSessions.set(sessionId, start)
    try {
      const snapshot = await ctx.sessionQuery.readSession(sessionId)
      signal.throwIfAborted()
      if (snapshot.session.cwd === undefined) {
        throw invalidParams(`session has no recorded cwd: ${sessionId}`)
      }
      if (snapshot.session.cwd !== cwd && await canonicalCwd(snapshot.session.cwd, signal) !== cwd) {
        throw invalidParams(`cwd does not match session ${sessionId}: expected ${snapshot.session.cwd}`)
      }
      // A child's log is the parent's tool execution, not an editor thread.
      if (isDelegatedSession(snapshot.session)) {
        throw invalidParams(`session is a subagent child and cannot be restored: ${sessionId}`)
      }
      if (replay) validateReplayableHistory(snapshot.events)
      const operationSignal = AbortSignal.any([start.controller.signal, signal])
      await startupGate.wait(operationSignal)
      const handle = await agents.resume({
        resumeSessionId: sessionId,
        agentOptions: agentOptions(config),
        signal: operationSignal,
        setup: installSessionSetup(mcpConfigs, operationSignal),
      })
      if (closed || operationSignal.aborted) {
        await handle.dispose()
        operationSignal.throwIfAborted()
        throw internalError('connection closed during session restore')
      }
      const record = makeRecord(handle, cwd, mcpConfigs)
      sessions.set(sessionId, record)
      return { record, events: snapshot.events }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof RequestError) throw error
      throw internalError(`session restore failed: ${errorChain(error)}`)
    } finally {
      /* v8 ignore next -- this exact operation owns the map entry until its finally block. */
      if (startingSessions.get(sessionId) === start) startingSessions.delete(sessionId)
      start.finish()
    }
  }

  const announceInitialCommands = (message: AnyMessage): void => {
    const sessionId = responseSessionId(message)
    if (sessionId === undefined) return
    const record = pendingCommandSnapshots.get(sessionId)
    if (record === undefined) return
    pendingCommandSnapshots.delete(sessionId)
    void refreshCommands(record)
  }

  ctx.on('commands/change', () => {
    for (const record of sessions.values()) {
      if (!pendingCommandSnapshots.has(record.sessionId)) notifyCommands(record)
    }
  })

  ctx.on('skills/change', () => {
    for (const record of sessions.values()) {
      if (pendingCommandSnapshots.has(record.sessionId)) continue
      void refreshCommands(record)
    }
  })

  ctx.on('llm/adapters-updated', () => {
    for (const record of sessions.values()) notifyConfigOptions(record)
  })

  const settleAfterQuiescence = (record: SessionRecord, inflight: AgentInflight): void => {
    if (inflight.settlementStarted) return
    inflight.settlementStarted = true
    void (async () => {
      const agent = record.agent as Agent
      const subagents = ctx.get('subagents') as SubagentLifecycle | undefined
      const cancelled = inflight.cancellationDone.promise
      const idleAt = (seq: Session['seq']): boolean => agent.status === 'idle' && agent.session.seq === seq
      while (true) {
        await Promise.race([agent.whenIdle(), cancelled])
        if (inflight.cancelRequested) break
        const idleSeq = agent.session.seq
        const children = subagents === undefined
          ? false
          : await Promise.race([subagents.waitForTreeWork(agent), cancelled])
        if (inflight.cancelRequested) break
        if (children || !idleAt(idleSeq)) continue
        syncMode(record)
        await record.outputTail
        if (inflight.cancelRequested || idleAt(idleSeq)) break
      }
      if (inflight.cancelRequested) {
        await cancelled
        if (record.closing === undefined) syncMode(record)
        await record.outputTail
      }
      /* v8 ignore next -- this exact prompt owns the slot until settlement clears it. */
      if (record.inflight !== inflight) return
      record.inflight = undefined
      if (inflight.cancelRequested) {
        inflight.resolve('cancelled')
      } else if (inflight.agentError !== undefined) {
        inflight.reject(internalError(`turn failed: ${inflight.agentError.message}`))
      } else if (inflight.endReason?.kind === 'error') {
        inflight.reject(internalError(`turn failed: ${inflight.endReason.error.message}`))
      } else {
        inflight.resolve(inflight.endReason === undefined ? 'cancelled' : turnEndToStopReason(inflight.endReason))
      }
    })()
    /* v8 ignore start -- whenIdle, cancellationDone, and the contained output tail cannot reject. */
      .catch((error: unknown) => {
        if (record.inflight !== inflight) return
        record.inflight = undefined
        inflight.reject(internalError(`prompt settlement failed: ${errorChain(error)}`))
      })
    /* v8 ignore stop */
  }

  // Live text and reasoning deltas are process-local presentation frames: the
  // loop commits the assembled `assistant/message` (or a log-only
  // `assistant/attempt`) before it publishes the attempt's end frame, so these
  // updates never enter model context and the durable record stays the replay
  // source. Every attempt streams, including a retried one: ACP has no way to
  // retract chunks already delivered, and a retry appends to the same message
  // exactly as the former durable per-chunk projection did.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const record = ownedRecord(agent)
    if (record === undefined) return
    for (const update of projectStreamFrame(record, frame)) notify(record, update)
  })

  ctx.on('session/event', (session, event: SessionEvent) => {
    const record = sessions.get(session.id)
    if (record === undefined || record.agent?.session !== session) {
      // A delegated child's events reach the editor only through the parent
      // card that started it; every other session is foreign to this bridge.
      try {
        const child = delegations.childEvent(session, event)
        if (child === undefined) return
        const owner = ownedRecord(child.card.root)
        /* v8 ignore next -- a root that left the session map has already been disposed, which drops its links. */
        if (owner !== undefined) notify(owner, child.update)
      } catch (error: unknown) {
        logger.warn(`acp-interactive: subagent event projection failed: ${errorChain(error)}`)
      }
      return
    }
    try {
      if (event.type === 'turn/start' && record.inflight?.kind === 'agent' && record.inflight.turn !== undefined) {
        record.inflight.turn = event.data.turn
        record.inflight.endReason = undefined
        record.inflight.agentError = undefined
      }
      if (event.type === 'subagent/catalog') {
        const catalogUpdate = delegations.catalog(event.data)
        if (catalogUpdate !== undefined) notify(record, catalogUpdate.update)
      }
      for (const update of projectEvent(ctx, record, event, { delegations, mcp: record.mcp })) notify(record, update)
      if (event.type === 'assistant/message') {
        for (const block of event.data.message.content) {
          if (block.type === 'image') {
            notifyImage(
              record,
              'agent_message_chunk',
              block,
              assistantMessageId(record.sessionId, event.data.turn, event.data.step),
            )
          }
        }
      }
      if (event.type === 'plan/mode') {
        notifyMode(record, event.data.active ? PLAN_MODE_ID : DEFAULT_MODE_ID)
      }
    } catch (error: unknown) {
      logger.warn(`acp-interactive: event projection failed: ${errorChain(error)}`)
    } finally {
      const inflight = record.inflight
      if (inflight?.kind === 'agent' && event.type === 'turn/end' && inflight.turn === event.data.turn) {
        inflight.endReason = event.data.reason
        inflight.agentError = undefined
        settleAfterQuiescence(record, inflight)
      }
    }
  })

  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const inflight = ownedRecord(agent)?.inflight
    if (inflight?.kind === 'agent' && inflight.messageId === message.id) inflight.turn = turn
  })

  ctx.on('agent/error', ({ agent, error }) => {
    const record = ownedRecord(agent)
    const inflight = record?.inflight
    if (record === undefined || inflight?.kind !== 'agent') return
    inflight.agentError = new Error(errorChain(error))
    settleAfterQuiescence(record, inflight)
  })

  // Every tool dispatch runs inside its own delegation origin, so a child that
  // the tool body starts through `ctx.subagents` is attributed to this exact
  // call even when one parent step delegates several children in parallel.
  ctx.on('tools/execute', function (this: unknown, exec, next) {
    if (exec.agent === undefined) return next()
    return delegations.runDelegation({ agent: exec.agent, callId: exec.callId }, next)
  })

  ctx.on('subagent/start', (info) => {
    const opened = delegations.start(info, agents.get(info.id), agent => ownedRecord(agent) !== undefined)
    if (opened === undefined) return
    const record = ownedRecord(opened.card.root)
    /* v8 ignore next -- the tracker admitted this root synchronously through ownedRecord. */
    if (record === undefined) return
    notify(record, opened.update)
    if (record.inflight?.kind === 'agent' && record.inflight.cancelRequested) {
      interruptDescendants(opened.card.root)
    }
  })

  ctx.on('subagent/end', (info) => {
    const ended = delegations.end(info)
    if (ended === undefined) return
    const record = ownedRecord(ended.card.root)
    /* v8 ignore next -- a disposed root drops its links before its children can settle. */
    if (record === undefined) return
    notify(record, ended.update)
    if (record.inflight?.kind === 'agent' && record.inflight.cancelRequested) {
      ended.card.root.cancel({ kind: 'user' })
      interruptDescendants(ended.card.root)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => { delegations.dispose(agent) })

  // Children carry an approval policy pinned to `never`, so they never reach
  // this listener; only an exact bridge-owned root agent can ask the editor.
  ctx.on('approval/request', (request, next) => {
    const record = ownedRecord(request.agent)
    if (record === undefined || request.callId === undefined) return next()
    return conn.client.request(
      methods.client.session.requestPermission,
      {
      sessionId: record.sessionId,
      toolCall: { toolCallId: request.callId },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
      },
      request.signal === undefined ? undefined : { cancellationSignal: request.signal },
    ).then(({ outcome }) => {
      if (outcome.outcome === 'cancelled') return 'cancelled'
      return outcome.optionId === 'allow-once' ? 'allowed-once' : 'rejected'
    })
  })

  const runCommand = async (
    record: SessionRecord,
    text: string,
    inflight: CommandInflight,
  ): Promise<PromptResponse> => {
    try {
      const execution = await commands.execute(record.agent as Agent, text, [], inflight.controller.signal)
      const rendered = execution === undefined
        ? `Error: unknown command: ${text}`
        : execution.result.kind === 'error'
          ? `Error: ${execution.result.text}`
          : execution.result.text
      if (rendered !== undefined && rendered.length > 0) {
        notify(record, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: rendered },
          messageId: `command:${randomUUID()}`,
        })
      }
      syncMode(record)
      await record.outputTail
      return { stopReason: 'end_turn' }
    } catch (error: unknown) {
      if (inflight.cancelRequested || inflight.controller.signal.aborted) return { stopReason: 'cancelled' }
      notify(record, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Error: command failed: ${renderThrown(error)}` },
        messageId: `command:${randomUUID()}`,
      })
      await record.outputTail
      return { stopReason: 'end_turn' }
    } finally {
      /* v8 ignore next -- this command owns the slot until its own finally block. */
      if (record.inflight === inflight) record.inflight = undefined
      inflight.finish()
    }
  }

  const makeAgent = (): BridgeHandlers => {
    return {
      initialize(params: HybridInitializeRequest): Promise<InitializeResponse> {
        const capabilities = params.clientCapabilities ?? params.capabilities
        clientName = params.clientInfo?.name ?? params.info?.name
        terminalOutputEnabled = capabilities?._meta?.['terminal_output'] === true
        imagePromptEnabled = supportsImageMediaTypes(ctx.get('attachments')?.imageLimits?.mediaTypes)
        elicitationEnabled = capabilities?.elicitation?.form !== undefined
          && capabilities.elicitation.form !== null
        booleanConfigEnabled = capabilities?.session?.configOptions?.boolean !== undefined
          && capabilities.session.configOptions.boolean !== null
        planCardsEnabled = capabilities?.plan !== undefined && capabilities.plan !== null
        return Promise.resolve({
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: AGENT_NAME, version: PACKAGE_VERSION },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: imagePromptEnabled, audio: false, embeddedContext: false },
            mcpCapabilities: { http: true },
            sessionCapabilities: {
              list: {},
              resume: {},
              close: {},
            },
          },
          authMethods: authMethodsFor(capabilities),
        })
      },

      authenticate(_params: AuthenticateRequest): Promise<void> {
        return Promise.resolve()
      },

      async newSession(params: NewSessionRequest, signal: AbortSignal): Promise<NewSessionResponse> {
        assertOpen()
        validateSessionParams(params)
        const cwd = await canonicalCwd(params.cwd, signal)
        const mcpConfigs = validateMcpServers(params.mcpServers, cwd)
        await waitForCredentialsReady(ctx, signal)
        await assertSessionCredential(ctx, config, signal)
        signal.throwIfAborted()
        const sessionId = brandString<SessionId>(randomUUID())
        const isProbe = (clientName === 't3-code-provider-test' || clientName === 't3-code-provider-probe')
          && mcpConfigs.length === 0
        let record: SessionRecord
        if (isProbe) {
          const probeData = new ArraySessionData(
            checkSessionLog(sessionId, buildSessionHeader(sessionId, { cwd }), [], SessionLogOffset(0), 'snapshot'),
            ctx.sessionData,
          )
          record = makeProbeRecord(ctx.sessions.prepare(probeData, { mode: 'create' }), cwd, mcpConfigs)
        } else {
          const settled = Promise.withResolvers<void>()
          const start: StartOperation = {
            controller: new AbortController(),
            done: settled.promise,
            finish: () => { settled.resolve() },
          }
          startingSessions.set(sessionId, start)
          try {
            const operationSignal = AbortSignal.any([start.controller.signal, signal])
            let handle: AgentHandle
            try {
              await startupGate.wait(operationSignal)
              handle = await agents.create({
                sessionId,
                meta: { cwd },
                agentOptions: agentOptions(config),
                signal: operationSignal,
                setup: installSessionSetup(mcpConfigs, operationSignal),
              })
            } catch (error: unknown) {
              signal.throwIfAborted()
              throw internalError(`session creation failed: ${errorChain(error)}`)
            }
            /* v8 ignore next 4 -- a real stdio close can race the asynchronous agent factory. */
            if (closed || operationSignal.aborted) {
              await handle.dispose()
              operationSignal.throwIfAborted()
              throw internalError('connection closed during session/new')
            }
            record = makeRecord(handle, cwd, mcpConfigs)
          } finally {
            /* v8 ignore next -- this exact operation owns the map entry until its finally block. */
            if (startingSessions.get(sessionId) === start) startingSessions.delete(sessionId)
            start.finish()
          }
        }
        sessions.set(sessionId, record)
        pendingCommandSnapshots.set(sessionId, record)
        try {
          const modes = modeState(record)
          const setup = await serializeConfig(record, () => sessionSetupConfig(record, signal))
          return {
            sessionId,
            ...sessionSetupResponse(setup, modes),
          }
        } catch (error: unknown) {
          await closeRecord(record)
          throw internalError(`session creation failed: ${errorChain(error)}`)
        }
      },

      async listSessions(params: ListSessionsRequest, signal: AbortSignal): Promise<ListSessionsResponse> {
        assertOpen()
        if (params.cursor !== undefined && params.cursor !== null) {
          throw invalidParams('session/list cursors are not supported')
        }
        if (params.cwd !== undefined && params.cwd !== null && !isAbsolute(params.cwd)) {
          throw invalidParams(`cwd must be an absolute path: ${params.cwd}`)
        }
        const filterCwd = params.cwd === undefined || params.cwd === null
          ? undefined
          : await canonicalCwd(params.cwd, signal)
        const listed = (await ctx.sessionQuery.listSessions(signal))
          .filter(record => record.header.cwd !== undefined && !isDelegatedSession(record.header))
        const records = filterCwd === undefined
          ? listed
          : (await Promise.all(listed.map(async (record) => {
            const recordedCwd = record.header.cwd as string
            if (recordedCwd === filterCwd) return record
            return await canonicalCwd(recordedCwd, signal) === filterCwd ? record : undefined
          }))).filter((record): record is NonNullable<typeof record> => record !== undefined)
        const titleResults = await ctx.sessionQuery.readTitleSnapshots(records.map(record => record.header.id))
        signal.throwIfAborted()
        const titles = new Map(titleResults.flatMap((result) => {
          if (result.status === 'rejected') {
            logger.warn(`acp-interactive: title read failed for session ${result.sessionId}: ${errorChain(result.reason)}`)
            return []
          }
          return result.value.title === undefined ? [] : [[result.sessionId, result.value.title.title] as const]
        }))
        return {
          sessions: records.map((record) => {
            const title = titles.get(record.header.id)
            return {
              sessionId: record.header.id,
              cwd: record.header.cwd as string,
              ...title === undefined ? {} : { title },
            }
          }),
        }
      },

      async loadSession(params: LoadSessionRequest, signal: AbortSignal): Promise<CompatLoadSessionResponse> {
        const { record, events } = await resumeRecord(params, true, signal)
        try {
          const initialConfig = serializeConfig(record, () => sessionSetupConfig(record, signal))
          for (const update of await replayHistory(ctx, record, events)) notify(record, update)
          await refreshCommands(record)
          const [setup] = await Promise.all([initialConfig, record.outputTail])
          return sessionSetupResponse(setup, modeState(record))
        } catch (error: unknown) {
          await closeRecord(record)
          throw internalError(`session history projection failed: ${errorChain(error)}`)
        }
      },

      async resumeSession(params: ResumeSessionRequest, signal: AbortSignal): Promise<CompatResumeSessionResponse> {
        const { record } = await resumeRecord(params, false, signal)
        try {
          const initialConfig = serializeConfig(record, () => sessionSetupConfig(record, signal))
          await refreshCommands(record)
          const [setup] = await Promise.all([initialConfig, record.outputTail])
          return sessionSetupResponse(setup, modeState(record))
        } catch (error: unknown) {
          await closeRecord(record)
          throw internalError(`session resume failed: ${errorChain(error)}`)
        }
      },

      async closeSession(params: CloseSessionRequest, signal: AbortSignal): Promise<CloseSessionResponse> {
        assertOpen()
        signal.throwIfAborted()
        const sessionId = brandString<SessionId>(params.sessionId)
        const starting = startingSessions.get(sessionId)
        if (starting !== undefined) {
          starting.controller.abort(new Error('ACP session closed during restore'))
          await starting.done
          signal.throwIfAborted()
        }
        const record = sessions.get(sessionId)
        if (record === undefined) {
          if (starting !== undefined) return {}
          throw invalidParams(`unknown session: ${sessionId}`)
        }
        await closeRecord(record)
        signal.throwIfAborted()
        return {}
      },

      setSessionConfigOption(
        params: SetSessionConfigOptionRequest,
        signal: AbortSignal,
      ): Promise<SetSessionConfigOptionResponse> {
        assertOpen()
        signal.throwIfAborted()
        const record = requireSession(brandString<SessionId>(params.sessionId))
        return serializeConfig(record, async () => {
          signal.throwIfAborted()
          /* v8 ignore next -- a close racing after requireSession is a defensive cross-request guard. */
          if (record.closing !== undefined) throw invalidParams(`session is closing: ${record.sessionId}`)
          if (params.configId === MODEL_CONFIG_ID) {
            if (typeof params.value !== 'string') throw invalidParams('model configuration requires a select value')
            const available = await configOptions(record, signal)
            signal.throwIfAborted()
            if (!hasModelValue(available, params.value)) throw invalidParams(`unknown model selection: ${params.value}`)
            let route: { provider: string; model: string }
            try {
              route = decodeModelValue(params.value)
            } catch (error: unknown) {
              /* v8 ignore next -- advertised model values are emitted only by encodeModelValue(). */
              throw invalidParams(error instanceof Error ? error.message : String(error))
            }
            let resolved: Awaited<ReturnType<typeof ctx.llm.resolveCallConfig>>
            try {
              resolved = await ctx.llm.resolveCallConfig(route, signal)
            } catch (error: unknown) {
              signal.throwIfAborted()
              throw invalidParams(`model is unavailable: ${errorChain(error)}`)
            }
            signal.throwIfAborted()
            applyModelSelection(record, {
              provider: resolved.provider,
              model: resolved.model,
            })
          } else if (params.configId === REASONING_CONFIG_ID) {
            if (typeof params.value !== 'string') throw invalidParams('reasoning configuration requires a select value')
            const available = await configOptions(record, signal)
            signal.throwIfAborted()
            if (!hasReasoningValue(available, params.value)) {
              throw invalidParams(`unknown reasoning effort: ${params.value}`)
            }
            const current = currentSelection(record)
            /* v8 ignore next -- without a current route, configOptions advertises no reasoning selector. */
            if (current === undefined) throw invalidParams('reasoning configuration has no current model route')
            let reasoningEffort: ReturnType<typeof decodeReasoningValue>
            try {
              reasoningEffort = decodeReasoningValue(params.value)
            } catch (error: unknown) {
              /* v8 ignore next -- advertised values are emitted by config-options.ts. */
              throw invalidParams(error instanceof Error ? error.message : String(error))
            }
            const nextSelection: ModelSelection = {
              provider: current.provider,
              model: current.model,
              ...reasoningEffort === undefined ? {} : { reasoningEffort },
            }
            try {
              await ctx.llm.resolveCallConfig(nextSelection, signal)
            } catch (error: unknown) {
              signal.throwIfAborted()
              throw invalidParams(`reasoning effort is unavailable: ${errorChain(error)}`)
            }
            signal.throwIfAborted()
            applyModelSelection(record, nextSelection)
          } else if (params.configId === PERMISSION_CONFIG_ID) {
            if (typeof params.value !== 'string') throw invalidParams('permission configuration requires a select value')
            const permissions = permissionDirectory(ctx)
            if (permissions === undefined) throw invalidParams('permission configuration is unavailable')
            if (!permissions.names.includes(params.value)) {
              throw invalidParams(`unknown permission preset: ${params.value}`)
            }
            // A running session accepts the switch: the preset events commit to the
            // durable log immediately and take effect on the next confined call and
            // approval request, so the editor permission selector works at any time.
            const agent = await materializeProbeRecord(record, signal)
            const controller = new AbortController()
            const executionSignal = AbortSignal.any([controller.signal, signal])
            const execution = await commands.execute(
              agent,
              `/permission ${params.value}`,
              [],
              executionSignal,
            )
            signal.throwIfAborted()
            if (execution === undefined) throw internalError('permission command is unavailable')
            if (execution.result.kind === 'error') throw invalidParams(execution.result.text)
            notifyConfigOptions(record)
          } else {
            throw invalidParams(`unknown session configuration option: ${params.configId}`)
          }
          return { configOptions: await configOptions(record, signal) }
        })
      },

      async setSessionMode(params: SetSessionModeRequest, signal: AbortSignal): Promise<SetSessionModeResponse> {
        assertOpen()
        signal.throwIfAborted()
        const record = requireSession(brandString<SessionId>(params.sessionId))
        const planMode = planModeDirectory(ctx)
        if (planMode === undefined) throw invalidParams('session modes are unavailable')
        if (params.modeId !== DEFAULT_MODE_ID && params.modeId !== PLAN_MODE_ID) {
          throw invalidParams(`unknown session mode: ${params.modeId}`)
        }
        const agent = await materializeProbeRecord(record, signal)
        planMode.set(agent, params.modeId === PLAN_MODE_ID)
        syncMode(record)
        await record.outputTail
        signal.throwIfAborted()
        return {}
      },

      async prompt(params: PromptRequest, signal: AbortSignal): Promise<PromptResponse> {
        assertOpen()
        signal.throwIfAborted()
        const record = requireSession(brandString<SessionId>(params.sessionId))
        if (record.configuring > 0) throw invalidParams('a session configuration change is in flight')
        if (record.inflight !== undefined) throw invalidParams('a prompt is already in flight for this session')
        const admissionDone = Promise.withResolvers<void>()
        const admission: AdmissionInflight = {
          kind: 'admission',
          controller: new AbortController(),
          cancelRequested: false,
          done: admissionDone.promise,
          finish: () => { admissionDone.resolve() },
        }
        record.inflight = admission
        const requestAborted = (): void => {
          const current = record.inflight
          if (current?.kind === 'admission' || current?.kind === 'command') {
            current.cancelRequested = true
            current.controller.abort(signal.reason)
          } else {
            /* The listener is removed before this exact prompt releases its inflight slot. */
            cancelAgentPrompt(record, current as AgentInflight, false)
          }
        }
        signal.addEventListener('abort', requestAborted, { once: true })
        /* v8 ignore next -- the SDK invokes a request handler before a later cancellation notification can run. */
        if (signal.aborted) requestAborted()
        try {
        let content: ContentBlock[]
        let commandText: string | undefined
        let dispatchCommand = false
        try {
          const agent = await materializeProbeRecord(record, admission.controller.signal)
          const selection = agent.model.current()
          content = await admitPrompt(
            ctx,
            agent,
            selection,
            params.prompt,
            imagePromptEnabled,
            admission.controller.signal,
          )
          commandText = admittedCommandText(params.prompt, content)
          if (commandText?.startsWith('/') === true) {
            const parsed = parseCommand(commandText)
            const command = parsed === undefined ? undefined : commands.find(agent, parsed.name)
            if (command !== undefined) {
              dispatchCommand = true
            } else {
              const skill = parsed === undefined ? undefined : await skills.get(parsed.name, {
                cwd: record.cwd,
                scope: agent,
                signal: admission.controller.signal,
              })
              dispatchCommand = skill === undefined || !isUserInvocable(skill)
            }
          }
          if (!dispatchCommand && isT3CodeClient(clientName)) {
            content = await adaptT3SkillPrompt(
              params.prompt,
              content,
              async (skillName) => {
                if (commands.find(agent, skillName) !== undefined) return false
                const skill = await skills.get(skillName, {
                  cwd: record.cwd,
                  scope: agent,
                  signal: admission.controller.signal,
                })
                return skill !== undefined && isUserInvocable(skill)
              },
              admission.controller.signal,
            )
          }
          // A model turn on the official DeepSeek route without a key is answered
          // with auth_required here rather than as a model-call failure later.
          if (!dispatchCommand) {
            await assertRouteCredential(ctx, selection?.provider, admission.controller.signal)
          }
        } catch (error: unknown) {
          if (admission.cancelRequested || admission.controller.signal.aborted) {
            await record.mcp.dispose()
            return { stopReason: 'cancelled' }
          }
          /* v8 ignore next -- non-InteractivePromptError failures (like RequestError from lazy materialization) rethrow unchanged. */
          if (!(error instanceof InteractivePromptError)) throw error
          throw error.kind === 'invalid' ? invalidParams(error.message) : internalError(error.message)
        } finally {
          admission.finish()
          /* v8 ignore next -- admission remains installed until this finally block; close only cancels it. */
          if (record.inflight === admission) record.inflight = undefined
        }
        if (admission.cancelRequested || admission.controller.signal.aborted) {
          await record.mcp.dispose()
          return { stopReason: 'cancelled' }
        }
        if (dispatchCommand && commandText !== undefined) {
          const completed = Promise.withResolvers<void>()
          const inflight: CommandInflight = {
            kind: 'command',
            controller: new AbortController(),
            cancelRequested: false,
            done: completed.promise,
            finish: () => { completed.resolve() },
          }
          record.inflight = inflight
          const response = await runCommand(record, commandText, inflight)
          if (response.stopReason === 'cancelled') await record.mcp.dispose()
          notifyConfigOptions(record)
          return response
        }

        const agent = record.agent as Agent
        if (agents.get(agent.id) !== agent) {
          throw internalError('prompt was not queued: the agent was disposed outside the bridge')
        }
        const completion = Promise.withResolvers<StopReason>()
        const message = createUserMessage({ content, source: { kind: 'user' } })
        const inflight: AgentInflight = {
          kind: 'agent',
          resolve: completion.resolve,
          reject: completion.reject,
          messageId: message.id,
          turn: undefined,
          endReason: undefined,
          agentError: undefined,
          cancelRequested: false,
          cancellationDone: Promise.withResolvers<void>(),
          settlementStarted: false,
          usage: createTurnUsage(),
        }
        record.inflight = inflight
        try {
          agent.followup(message)
        } catch (error: unknown) {
          record.inflight = undefined
          throw internalError(`prompt was not queued: ${renderThrown(error)}`)
        }
        settleAfterQuiescence(record, inflight)
        const stopReason = await completion.promise
        if (stopReason === 'cancelled') await record.mcp.dispose()
        const usage = finalizeTurnUsage(inflight.usage)
        return usage === undefined ? { stopReason } : { stopReason, usage }
        } finally {
          signal.removeEventListener('abort', requestAborted)
        }
      },

      async cancel(params: CancelNotification): Promise<void> {
        const record = sessions.get(brandString<SessionId>(params.sessionId))
        if (record === undefined) return
        const inflight = record.inflight
        if (inflight?.kind === 'admission' || inflight?.kind === 'command') {
          inflight.cancelRequested = true
          inflight.controller.abort(new Error('ACP command cancelled'))
          await inflight.done
          await record.mcp.dispose()
          return
        }
        if (record.agent === undefined) {
          await record.outputTail
          await record.mcp.dispose()
          return
        }
        if (inflight?.kind === 'agent') {
          cancelAgentPrompt(record, inflight, false)
          await inflight.cancellationDone.promise
        } else {
          record.agent.cancel({ kind: 'user' })
          interruptDescendants(record.agent)
          await record.agent.whenIdle()
          await waitForCancelledDescendants(record.agent)
        }
        await record.outputTail
        await record.mcp.dispose()
      },
    }
  }

  /* v8 ignore next 4 -- production stdio wiring; tests inject config.stream. */
  const baseStream: Stream = config.stream ?? ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  )
  const handlers = makeAgent()
  const app = agent({ name: AGENT_NAME })
    .onRequest(methods.agent.initialize, parseHybridInitializeRequest, ({ params }) => handlers.initialize(params))
    .onRequest(methods.agent.authenticate, ({ params }) => handlers.authenticate(params))
    .onRequest(methods.agent.session.new, ({ params, signal }) => handlers.newSession(params, signal))
    .onRequest(methods.agent.session.list, ({ params, signal }) => handlers.listSessions(params, signal))
    .onRequest(methods.agent.session.load, ({ params, signal }) => handlers.loadSession(params, signal))
    .onRequest(methods.agent.session.resume, ({ params, signal }) => handlers.resumeSession(params, signal))
    .onRequest(methods.agent.session.close, ({ params, signal }) => handlers.closeSession(params, signal))
    .onRequest(methods.agent.session.setConfigOption, ({ params, signal }) => (
      handlers.setSessionConfigOption(params, signal)
    ))
    .onRequest(methods.agent.session.setMode, ({ params, signal }) => handlers.setSessionMode(params, signal))
    .onRequest(methods.agent.session.prompt, ({ params, signal }) => handlers.prompt(params, signal))
    .onNotification(methods.agent.session.cancel, ({ params }) => handlers.cancel(params))
  conn = app.connect(observeOutbound(baseStream, announceInitialCommands))

  ctx.on('user-questions/request', acpQuestionAnswerer(
    (request) => {
      if (request.agent === undefined) return undefined
      return ownedRecord(request.agent)?.sessionId
    },
    () => elicitationEnabled,
    (request, options) => conn.client.request(methods.client.elicitation.create, request, options),
    {
      collapsibleSingleChoiceOther: () => isT3CodeClient(clientName),
      planCards: () => planCardsEnabled,
      notifyPlan: (sessionId, update) => {
        const record = sessions.get(brandString<SessionId>(sessionId))
        /* v8 ignore next -- the answerer resolved this id from an owned live record. */
        if (record === undefined) return Promise.resolve()
        notify(record, update)
        return record.outputTail
      },
    },
  ))

  let quiescing: Promise<void> | undefined
  const quiesce = (): Promise<void> => {
    if (quiescing !== undefined) return quiescing
    closed = true
    const starts = [...startingSessions.values()]
    for (const start of starts) start.controller.abort(new Error('interactive ACP bridge disposed'))
    startupGate.dispose()
    const records = [...sessions.values()]
    sessions.clear()
    pendingCommandSnapshots.clear()
    const closing = records.flatMap(record => record.closing === undefined ? [] : [record.closing])
    const batch = records.filter(record => record.closing === undefined)
    for (const record of batch) cancelRecord(record, new Error('interactive ACP bridge disposed'))
    const batchClose = (async () => {
      await Promise.all([
        ...batch.map(record => awaitRecordIdle(record)),
      ])
      const batchAgents = batch.flatMap(record => record.agent === undefined ? [] : [record.agent])
      await drainDescendants(batchAgents)
      for (const agent of batchAgents) delegations.dispose(agent)
      const results = await Promise.allSettled(batch.map(disposeRecord))
      const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
      if (failures.length > 0) {
        throw new AggregateError(failures, failures.map(failure => errorChain(failure)).join('; '))
      }
    })()
    for (const record of batch) record.closing = batchClose
    quiescing = (async () => {
      await Promise.all([...closing, batchClose, ...starts.map(start => start.done)])
    })()
    return quiescing
  }

  conn.signal.addEventListener('abort', () => {
    void quiesce().catch((error: unknown) => {
      logger.warn(`acp-interactive: teardown failed: ${String(error)}`)
    })
  }, { once: true })

  void conn.closed
    /* v8 ignore start -- the SDK resolves `closed` for input failures; this guard protects alternate Stream implementations. */
    .catch((error: unknown) => { logger.warn(`acp-interactive: connection closed with an error: ${String(error)}`) })
    /* v8 ignore stop */
    .then(quiesce)
    .catch((error: unknown) => { logger.warn(`acp-interactive: teardown failed: ${String(error)}`) })

  ctx.effect(() => quiesce, 'acp-interactive.connection')
}

function projectStreamFrame(record: SessionRecord, frame: AssistantStreamFrame): SessionNotification['update'][] {
  switch (frame.type) {
    case 'start':
      record.attempt = { attemptId: frame.attemptId, turn: frame.turn, step: frame.step }
      return []
    case 'chunk': {
      const attempt = record.attempt
      if (attempt?.attemptId !== frame.attemptId) return []
      const chunk = frame.chunk
      const messageId = assistantMessageId(record.sessionId, attempt.turn, attempt.step)
      if (chunk.type === 'text-delta') {
        return [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk.text }, messageId }]
      }
      if (chunk.type === 'reasoning-delta') {
        return [{
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: chunk.text },
          messageId: thoughtMessageId(messageId),
        }]
      }
      if (chunk.type === 'usage') return projectUsageSample(record.usage, attempt.turn, attempt.step, chunk.usage)
      return []
    }
    case 'end':
      if (record.attempt?.attemptId === frame.attemptId) record.attempt = undefined
      return []
  }
}

function projectEvent(
  ctx: Context,
  record: SessionRecord,
  event: SessionEvent,
  live?: { readonly delegations: SubagentTracker; readonly mcp: SessionMcpHandle },
): SessionNotification['update'][] {
  switch (event.type) {
    case 'assistant/message':
      // The message text was streamed live from the attempt's frames; only the
      // settlement's token accounting is new here.
      if (event.data.usage === undefined) return []
      if (live !== undefined && record.inflight?.kind === 'agent') {
        recordTurnUsage(record.inflight.usage, event.data.usage)
      }
      return projectUsageSample(record.usage, event.data.turn, event.data.step, event.data.usage)
    case 'assistant/attempt':
      // Log-only evidence of a failed, retried, or abandoned attempt. It is not
      // model-visible surface, so it must never reach the editor as a message.
      return []
    case 'tool/call': {
      const mcpIdentity = live?.mcp.resolveToolIdentity(event.data.name)
      const view = (record.presenter as ToolPresenter).call(
        event.data.callId,
        event.data.name,
        event.data.arguments,
        mcpIdentity,
      )
      return [projectToolCall(event.data.callId, view, record.terminal, mcpIdentity)]
    }
    case 'tool/result': {
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return []
      const message = event.data.message
      const isError = message.isError === true
      const presenter = record.presenter as ToolPresenter
      const mcpIdentity = presenter.identityOf(message.toolCallId)
      const view = presenter.result(
        message.toolCallId,
        message.content as ContentBlock[],
        isError,
        event.data.meta,
      )
      const update = projectToolResult(message.toolCallId, view, isError, record.terminal, mcpIdentity)
      const delegated = live?.delegations.parentResult(record.agent as Agent, message.toolCallId, update, isError)
      return [delegated ?? update]
    }
    case 'todo/write':
      return [{ sessionUpdate: 'plan', ...todosToPlan(event.data.todos) }]
    case 'session/title':
      return [{
        sessionUpdate: 'session_info_update',
        title: event.data.title,
        updatedAt: new Date(event.time).toISOString(),
      }]
    case 'request/context': {
      record.usage.size = event.data.contextWindow
      return record.usage.size === undefined
        ? []
        : [{ sessionUpdate: 'usage_update', size: record.usage.size, used: record.usage.used }]
    }
    case 'compaction/end':
      return event.data.error !== undefined
        ? []
        : projectCompactionUsage(ctx, record.session, record.usage)
    default:
      return []
  }
}

async function replayHistory(
  ctx: Context,
  record: SessionRecord,
  events: readonly SessionEvent[],
): Promise<SessionNotification['update'][]> {
  validateReplayableHistory(events)
  const updates: SessionNotification['update'][] = []
  let lastPlan: Extract<SessionEvent, { type: 'todo/write' }> | undefined
  let lastTitle: Extract<SessionEvent, { type: 'session/title' }> | undefined
  let lastContext: Extract<SessionEvent, { type: 'request/context' }> | undefined
  let lastUsage: Extract<SessionEvent, { type: 'assistant/message' }> | undefined
  let lastCompactionEndSeq: SessionEvent['seq'] | undefined

  for (const event of events) {
    switch (event.type) {
      case 'user/message':
        if (event.data.source.kind === 'user') {
          updates.push(...await replayMessageContent(ctx, 'user_message_chunk', event.data.content, event.data.id))
        }
        break
      case 'assistant/message':
        updates.push(...await replayMessageContent(
          ctx,
          'agent_message_chunk',
          event.data.message.content,
          assistantMessageId(record.sessionId, event.data.turn, event.data.step),
        ))
        if (event.data.usage !== undefined) lastUsage = event
        break
      case 'tool/call':
      case 'tool/result':
        updates.push(...projectEvent(ctx, record, event))
        break
      case 'todo/write':
        lastPlan = event
        break
      case 'session/title':
        lastTitle = event
        break
      case 'request/context':
        lastContext = event
        break
      case 'compaction/end':
        if (event.data.error === undefined) lastCompactionEndSeq = event.seq
        break
      default:
        // Other durable events do not have an ACP history projection.
        break
    }
  }

  if (lastPlan !== undefined) {
    updates.push({ sessionUpdate: 'plan', ...todosToPlan(lastPlan.data.todos) })
  }
  if (lastTitle !== undefined) {
    updates.push({
      sessionUpdate: 'session_info_update',
      title: lastTitle.data.title,
      updatedAt: new Date(lastTitle.time).toISOString(),
    })
  }
  record.usage.size = lastContext?.data.contextWindow
  if (lastUsage?.data.usage !== undefined
    && (lastCompactionEndSeq === undefined || lastUsage.seq > lastCompactionEndSeq)) {
    updates.push(...projectUsageSample(record.usage, lastUsage.data.turn, lastUsage.data.step, lastUsage.data.usage))
  } else if (lastCompactionEndSeq !== undefined) {
    updates.push(...projectCompactionUsage(ctx, record.session, record.usage))
  }
  return updates
}

async function replayMessageContent(
  ctx: Context,
  kind: 'user_message_chunk' | 'agent_message_chunk',
  content: readonly ContentBlock[],
  messageId: string,
): Promise<SessionNotification['update'][]> {
  const updates: SessionNotification['update'][] = []
  for (const block of content) {
    switch (block.type) {
      case 'text':
        updates.push({ sessionUpdate: kind, content: { type: 'text', text: block.text }, messageId })
        break
      case 'reasoning':
        /* v8 ignore next -- validateReplayableHistory rejects reasoning in a user message first. */
        if (kind !== 'agent_message_chunk') throw new Error('unsupported restored user message content: reasoning')
        updates.push({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: block.text },
          messageId: thoughtMessageId(messageId),
        })
        break
      case 'tool-call':
        /* v8 ignore next 3 -- validateReplayableHistory rejects tool blocks in a user message first. */
        if (kind === 'user_message_chunk') {
          throw new Error(`unsupported restored user message content: ${block.type}`)
        }
        /* v8 ignore next -- assistant tool blocks are represented by their paired tool events. */
        break
      case 'image':
        updates.push({ sessionUpdate: kind, content: await projectImage(ctx, block.attachment), messageId })
        break
      /* v8 ignore next 2 -- validateReplayableHistory rejects merge-extensible content first. */
      default:
        throw new Error(`unsupported restored session content: ${(block as { type: string }).type}`)
    }
  }
  return updates
}

function validateReplayableHistory(events: readonly SessionEvent[]): void {
  for (const event of events) {
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      for (const block of event.data.content) {
        if (block.type !== 'text' && block.type !== 'image') {
          throw new Error(`unsupported restored user message content: ${block.type}`)
        }
      }
    } else if (event.type === 'assistant/message') {
      const supportedTypes: ReadonlySet<string> = new Set(['text', 'reasoning', 'image', 'tool-call'])
      for (const block of event.data.message.content) {
        /* v8 ignore next 2 -- typed first-party content is exhaustive; durable data still fails closed. */
        if (!supportedTypes.has(block.type)) {
          throw new Error(`unsupported restored session content: ${(block as { type: string }).type}`)
        }
      }
    } else if (event.type === 'tool/result') {
      for (const block of event.data.message.content) {
        if (block.type !== 'text') {
          throw new Error(`unsupported restored tool result content: ${block.type}`)
        }
      }
    }
  }
}

function assistantMessageId(sessionId: SessionId, turn: number, step: number): string {
  return `${sessionId}:assistant:${turn}:${step}`
}

function thoughtMessageId(messageId: string): string {
  return `${messageId}:thought`
}

/**
 * Map a whole harness todo list to ACP's replacement-plan form.
 * @param todos - current complete todo list.
 * @returns one medium-priority ACP entry per todo.
 */
export function todosToPlan(todos: readonly TodoItem[]): { entries: Array<{
  content: string
  priority: 'medium'
  status: TodoItem['status']
}> } {
  return {
    entries: todos.map(todo => ({
      content: todo.content,
      priority: 'medium',
      status: todo.status,
    })),
  }
}

function observeOutbound(stream: Stream, onWritten: (message: AnyMessage) => void): Stream {
  const writer = stream.writable.getWriter()
  return {
    readable: stream.readable,
    writable: new WritableStream<AnyMessage>({
      async write(message) {
        await writer.write(message)
        onWritten(message)
      },
      /* v8 ignore next -- AgentSideConnection does not close a caller-owned outbound stream. */
      close: () => writer.close(),
      /* v8 ignore next -- AgentSideConnection does not abort a caller-owned outbound stream. */
      abort: (reason: unknown) => writer.abort(reason),
    }),
  }
}

function responseSessionId(message: AnyMessage): SessionId | undefined {
  /* v8 ignore next 2 -- outbound SDK responses are generated from typed handlers; this is a defensive observer parser. */
  if (!('result' in message) || typeof message.result !== 'object' || message.result === null
    || !('sessionId' in message.result) || typeof message.result.sessionId !== 'string') return undefined
  return brandString<SessionId>(message.result.sessionId)
}

function invalidParams(detail: string): RequestError {
  return RequestError.invalidParams(undefined, detail)
}

function internalError(detail: string): RequestError {
  return RequestError.internalError(undefined, detail)
}

function renderThrown(value: unknown): string {
  try {
    return String(value)
  } catch {
    return '<unrenderable thrown value>'
  }
}

function parseHybridInitializeRequest(raw: unknown): HybridInitializeRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalidParams('initialize params must be an object')
  }
  const input = raw as Record<string, unknown>
  const version = input.protocolVersion
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > 65_535) {
    throw invalidParams('initialize protocolVersion must be an integer between 0 and 65535')
  }
  return input as unknown as HybridInitializeRequest
}

function fallbackSelection(config: AcpInteractiveConfig): ModelSelection | undefined {
  return config.provider !== undefined && config.model !== undefined
    ? { provider: config.provider, model: config.model }
    : undefined
}

function agentOptions(config: AcpInteractiveConfig): { provider?: string; model?: string } {
  return {
    ...config.provider === undefined ? {} : { provider: config.provider },
    ...config.model === undefined ? {} : { model: config.model },
  }
}

function validateSessionParams(params: NewSessionRequest): void {
  if (!isAbsolute(params.cwd)) throw invalidParams(`cwd must be an absolute path: ${params.cwd}`)
  if (params.additionalDirectories !== undefined && params.additionalDirectories.length > 0) {
    throw invalidParams('additionalDirectories is not supported')
  }
}

function validateRestoredSessionParams(params: LoadSessionRequest | ResumeSessionRequest): void {
  if (!isAbsolute(params.cwd)) throw invalidParams(`cwd must be an absolute path: ${params.cwd}`)
  if (params.additionalDirectories !== undefined && params.additionalDirectories.length > 0) {
    throw invalidParams('additionalDirectories is not supported')
  }
}

/** Dispose MCP and agent ownership even when either teardown reports failure. */
async function disposeRecord(record: SessionRecord): Promise<void> {
  const mcp = await Promise.allSettled([record.mcp.dispose()])
  const agent = record.dispose === undefined ? [] : await Promise.allSettled([record.dispose()])
  const failures = [...mcp, ...agent].flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
  if (failures.length > 0) throw new AggregateError(failures, failures.map(errorChain).join('; '))
}
