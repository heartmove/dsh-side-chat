/**
 * dsh-side-chat host half: the /sidechat JSON API. Every side chat is an
 * ORDINARY session (no `origin: 'subagent'`) whose `meta.parentSession` points
 * at the conversation that launched it, kept archived so it appears in neither
 * the main session list nor the subagent catalog, and driven directly through
 * the live agent (followup). Model / reasoning-effort / permission are
 * inherited from the launching conversation at creation and adjustable later.
 *
 * DSH 0.1.7 admits archived sessions to no model step: its archived-session
 * gate answers `{ kind: 'reject' }` on `agent/pre-step` for a session in the
 * registry archive set, so a turn ends `blocked` before the first request. The
 * archive is therefore lifted (unarchived) for exactly as long as a side chat
 * has work queued and restored as soon as its agent settles — see
 * `deliver`/`settleTurn` below.
 *
 * All routes pass the same browser-trust fence as the /api gateway (loopback
 * or trusted authority; cross-site markers refuse).
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import * as agentApi from '@deepseek-ai/dsh-agent'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { SettingsConflictError } from '@deepseek-ai/dsh-settings'
import z from 'schemastery'
import type {
  Context,
  SideAgent,
  SideAgentHandle,
  SideImageAttachmentRef,
  SideInstallModelSelection,
  SideInstallModelSwitchNotice,
  SideModelSelection,
  SideModelSelectionRef,
  SidePresetOption,
  SideSession,
  SideSessionEvent,
} from './context-types.ts'
import {
  activeTurnUserMessageIds,
  analyzeParentSnapshot,
  buildParentSyncBlock,
  createParentContextTool,
  PARENT_CONTEXT_TOOL_NAME,
  ParentEventCache,
  parentSyncCandidates,
  parentSyncContinuitySafe,
  type ParentEvent,
  type ParentSnapshotAnalysis,
  type ParentSyncBlock,
} from './parent-context/index.ts'
import { SUBCHAT_PREFS_DEFAULTS, type SubchatPrefs } from './settings-shared.ts'
import { DEFAULT_TRUST_PROTOCOL, isTrustedApiRequest, type ApiTrustProtocol } from './trust-fence.ts'
import { optionalBoolean, readJsonBody, requireString, SidechatError, writeError, writeJson, writeOk } from './wire.ts'

/** Plugin identity for cordis.yml rows. */
export const name = 'dsh-side-chat-plus'

/** Services required before mounting. */
export const inject = [
  'webServer',
  'sessions',
  'agents',
  'workspaceRegistry',
  'sessionQuery',
  'permissionPresets',
  'agentPresets',
  'llm',
  'attachments',
  'commands',
]

/**
 * Read one export of the agent package without tripping the ESM namespace.
 * A missing export is undefined here (older DSH lines), and a test double that
 * models a partial namespace throws on the unknown key instead.
 */
function readAgentExport(name: string): unknown {
  try {
    return (agentApi as unknown as Record<string, unknown>)[name]
  } catch {
    return undefined
  }
}

/**
 * Apply a side chat's model / reasoning-effort choice. Two runtime shapes exist:
 *
 * - DSH 0.2.1 and earlier: `installModelSelection(agentCtx, selection)` couples a
 *   MUTABLE ref to `system-prompt/assemble`, `agent/request`, and the model-switch
 *   notice, so a mid-conversation switch lands on a later step.
 * - DSH 0.2.2-alpha.3+: the choice became durable (`agent.model.select()` appends a
 *   `model/selection` event the step preparation fixes before assembly), the same
 *   installer now adds only the notice and takes no selection, and the agent loop
 *   throws when an `agent/request` listener proposes a route different from the
 *   step's fixed selection. `AgentModel` is the new-API marker: the 0.2.1 line
 *   exports no such symbol.
 *
 * Read through the namespace object rather than a named import: a named import
 * fails the ESM link on any build that drops the export, while this degrades to
 * the request-only waterfall in `start`.
 */
const installModelSelection = readAgentExport('installModelSelection') as
  | SideInstallModelSelection
  | SideInstallModelSwitchNotice
  | undefined

/** Whether this runtime records model choices durably on the agent (0.2.2+). */
const durableModelSelection = typeof readAgentExport('AgentModel') === 'function'

/**
 * Record one selection for the agent's NEXT step on a 0.2.2+ runtime. The
 * durable append is what prompt assembly and routing read afterwards, so a
 * switch made between turns (or mid-turn, before the next step prepares)
 * applies without touching request config. A no-op on the coupled 0.2.1 line,
 * which reads the mutable ref instead.
 */
const recordSelection = (agent: SideAgent, selection: SideModelSelection | undefined): void => {
  if (!durableModelSelection || selection === undefined) return
  try {
    agent.model?.select(selection)
  } catch (error) {
    console.warn('[dsh-side-chat] model selection record failed:', error instanceof Error ? error.message : String(error))
  }
}

/** Host-authoritative parent access and incremental-sync state (memory only). */
interface ParentSyncState {
  lookupEnabled: boolean
  syncEnabled: boolean
  /** Changes on every access/cancel transition; stale async results fail closed. */
  generation: number
  /** Changes only when lookup itself closes/reopens or lookup is granted to a message. */
  lookupGeneration: number
  /** Changes on explicit access changes; per-message sync-off does not invalidate prepared blocks. */
  syncGeneration: number
  /** Highest raw parent event seq accounted for by a successful scan/baseline. */
  scannedThroughSeq?: number
  lastObservedRevision?: string
  /** Establish a fresh boundary before any further automatic body injection. */
  needsRebaseline: boolean
}

/** One live side chat the host owns. */
interface SidechatRecord {
  childId: string
  parentSessionId: string
  handle: SideAgentHandle
  /** Live selection coupled to the agent; mutated by `sidechat.selectModel`. */
  selection: SideModelSelectionRef
  createdAt: number
  /**
   * Deliveries whose turn has not settled yet. The session stays unarchived
   * while this is non-zero and is archived again when it reaches zero, so a
   * followup sent mid-turn can never be archived out from under itself.
   */
  pendingTurns: number
  /**
   * Lookup permission recorded per delivered user-message id. The executing
   * tool call resolves the open turn's claimed message id from the side-chat
   * log, so queued messages with different switch values never borrow each
   * other's permission. Cleared once the agent becomes idle again.
   */
  messagePermissions: Map<string, boolean>
  /** Host-owned access state; browser payloads can disable but cannot grant sync. */
  parentSync: ParentSyncState
  /** Serializes sync preparation, delivery and cursor commit per side chat. */
  syncTail?: Promise<void>
  /** Aborts the current parent read when access closes, stop or dispose runs. */
  syncAbort?: AbortController
  /** Aborts authorized on-demand tool reads when parent access is explicitly closed. */
  lookupAbort?: AbortController
  /** True only while an in-flight sync build must be discarded by stop. */
  syncCancelled?: boolean
  /** Monotonic stop/dispose counter; queued turns capture it at admission. */
  cancelEpoch: number
  disposed?: boolean
}

/** Durable record list file (cleanup is a later feature; the list is the record). */
const RECORD_FILE = 'dsh-side-chat-sessions.json'

/** The record-list file path under the harness home. */
function recordFilePath(): string {
  return dshHomePath(RECORD_FILE)
}

/** Read the durable side-chat record list (absent/malformed → empty). */
async function readRecords(): Promise<Array<{ childId: string; parentSessionId: string; createdAt: number }>> {
  try {
    const raw = await readFile(recordFilePath(), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is { childId: string; parentSessionId: string; createdAt: number } => {
      const record = entry as Record<string, unknown> | null
      return typeof record?.childId === 'string' && typeof record?.parentSessionId === 'string'
    }).map((entry) => ({
      childId: entry.childId,
      parentSessionId: entry.parentSessionId,
      createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
    }))
  } catch {
    return []
  }
}

/** Persist the live side-chat record list (the "record" a future cleanup consumes). */
async function writeRecords(records: Array<{ childId: string; parentSessionId: string; createdAt: number }>): Promise<void> {
  const path = recordFilePath()
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(records, null, 2), 'utf8')
}

/** Browser-submitted prompt content part (text or base64 image). */
type PromptContentPart = { type: 'text'; text: string } | { type: 'image'; mediaType: string; data: string; name?: string }

/** Model-facing content block (text or durable image reference). */
type ContentBlock = { type: 'text'; text: string } | { type: 'image'; attachment: SideImageAttachmentRef }

/** One transcript block (text or durable image reference). */
type TranscriptBlock = { type: 'text'; text: string } | { type: 'image'; ref: SideImageAttachmentRef } | { type: 'reasoning'; text: string }

/** The lookup guidance appended as an extra text block (hidden from the UI). */
const GUIDANCE_MARKER = '[sidechat-guidance]'
const LOOKUP_GUIDANCE = `${GUIDANCE_MARKER}[需要时，请读取工作区文件或调用 ${PARENT_CONTEXT_TOOL_NAME} 工具查阅发起此问题的父会话记录来补充信息（只读、按需）；若已尽力仍不足，请说明限制。]`
const NO_LOOKUP_GUIDANCE = `${GUIDANCE_MARKER}[请仅基于上述内容直接回答，不要主动查阅工作区文件或父会话记录，也不要调用 ${PARENT_CONTEXT_TOOL_NAME}。]`
/** Legacy (pre-marker) guidance prefixes, filtered so older messages hide too. */
const LEGACY_GUIDANCE_PREFIXES = ['[需要时，请读取工作区文件', '[请仅基于上述内容']

/** Decode one base64 string into bytes (host-side; Node Buffer). */
function decodeBase64(data: string): Uint8Array {
  return new Uint8Array(Buffer.from(data, 'base64'))
}

/** Internal control-flow marker: a queued sync turn was cancelled before delivery. */
class SyncCancelledError extends Error {}

/** A user-role message value `agent.followup` accepts (identity + content + source). */
function userMessage(content: ContentBlock[], id = randomUUID()): { id: string; role: 'user'; content: ContentBlock[]; source: { kind: 'user' } } {
  return {
    id,
    role: 'user',
    content,
    source: { kind: 'user' },
  }
}

/** Fold a raw session event log into a minimal user/assistant transcript with image refs. */
function foldTranscript(events: readonly { type: string; data: Record<string, unknown> }[]): Array<{ role: 'user' | 'assistant'; blocks: TranscriptBlock[] }> {
  const fold = (content: unknown): TranscriptBlock[] => {
    if (!Array.isArray(content)) return []
    const blocks: TranscriptBlock[] = []
    for (const raw of content) {
      const b = raw as Record<string, unknown> | null
      if (b?.type === 'text' && typeof b.text === 'string') {
        const text = b.text
        const hidden = text.startsWith(GUIDANCE_MARKER) || LEGACY_GUIDANCE_PREFIXES.some((prefix) => text.startsWith(prefix))
        if (!hidden) blocks.push({ type: 'text', text })
      } else if (b?.type === 'image' && b.attachment !== null && typeof b.attachment === 'object') {
        blocks.push({ type: 'image', ref: b.attachment as SideImageAttachmentRef })
      } else if (b?.type === 'reasoning' && typeof b.text === 'string') {
        blocks.push({ type: 'reasoning', text: b.text })
      }
    }
    return blocks
  }
  const messages: Array<{ role: 'user' | 'assistant'; blocks: TranscriptBlock[] }> = []
  for (const event of events) {
    if (event.type === 'user/message') {
      // Skip plugin-injected runtime context (system prompt contexts like the
      // sandbox policy), which the loop projects as user/message events.
      const source = (event.data as { source?: { kind?: string } }).source
      if (source !== undefined && source.kind !== 'user') continue
      const blocks = fold(event.data.content)
      if (blocks.length > 0) messages.push({ role: 'user', blocks })
    } else if (event.type === 'assistant/message') {
      const message = event.data.message as Record<string, unknown> | null
      const blocks = fold(message?.content)
      if (blocks.length > 0) messages.push({ role: 'assistant', blocks })
    }
  }
  return messages
}

/** The start time of the still-open turn, or undefined when no turn is running. */
function openTurnStart(events: readonly SideSessionEvent[]): number | undefined {
  let lastStart: number | undefined
  let lastEnd: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') lastStart = event.time
    else if (event.type === 'turn/end') lastEnd = event.time
  }
  if (lastStart === undefined) return undefined
  if (lastEnd !== undefined && lastEnd >= lastStart) return undefined
  return lastStart
}

/** Schemastery schema for the user-facing preferences (validated by the settings service). */
const PrefsSchema: z<SubchatPrefs> = z.object({
  lookupDefault: z.boolean().default(SUBCHAT_PREFS_DEFAULTS.lookupDefault),
  sendImmediately: z.boolean().default(SUBCHAT_PREFS_DEFAULTS.sendImmediately),
  defaultPrompt: z.string().default(SUBCHAT_PREFS_DEFAULTS.defaultPrompt),
  bringMode: z.union(['draft', 'context']).default(SUBCHAT_PREFS_DEFAULTS.bringMode),
  panelHome: z.union(['floating', 'sidebar-right']).default(SUBCHAT_PREFS_DEFAULTS.panelHome),
})

// DSH 0.1.7 derives settings from the Loader entry's live Config fields.
// Volatile preferences update without disposing the running side chats.
export const Config = PrefsSchema.volatile()

/** Live settings face (bound when the settings service is mounted). */
interface SubchatSettingsFace {
  get(): { value?: unknown; revision?: number }
  update(patch: Record<string, unknown>, expectedRevision?: number): Promise<{ value?: unknown; revision?: number }>
}

/** The API method table bound to the plugin context and the live side-chat map. */
function buildApi(
  ctx: Context,
  sideChats: Map<string, SidechatRecord>,
  getSettings: () => SubchatSettingsFace | undefined,
  parentEventCache: ParentEventCache,
  isDisposed: () => boolean,
) {
  /** Persist the current live records (best-effort; never blocks the API). */
  const persist = (): void => {
    const records = [...sideChats.values()].map((record) => ({
      childId: record.childId,
      parentSessionId: record.parentSessionId,
      createdAt: record.createdAt,
    }))
    void writeRecords(records).catch((error: unknown) => {
      console.warn('[dsh-side-chat] record write failed:', error instanceof Error ? error.message : String(error))
    })
  }

  /** Narrow a payload value to a required boolean. */
  const requireBoolean = (payload: unknown, key: string): boolean => {
    const value = (payload as Record<string, unknown> | null)?.[key]
    if (typeof value !== 'boolean') throw new SidechatError('bad-request', `missing or invalid "${key}"`)
    return value
  }

  /** Narrow a payload value to a non-empty prompt content array. */
  const requireContent = (payload: unknown): PromptContentPart[] => {
    const record = payload as Record<string, unknown> | null
    const content = record?.content
    if (!Array.isArray(content) || content.length === 0) {
      throw new SidechatError('bad-request', 'missing or invalid "content"')
    }
    const parts: PromptContentPart[] = []
    for (const raw of content) {
      const part = raw as Record<string, unknown> | null
      if (part?.type === 'text' && typeof part.text === 'string' && part.text !== '') {
        parts.push({ type: 'text', text: part.text })
      } else if (part?.type === 'image' && typeof part.mediaType === 'string' && typeof part.data === 'string' && part.data !== '') {
        parts.push({
          type: 'image',
          mediaType: part.mediaType,
          data: part.data,
          ...(typeof part.name === 'string' && part.name !== '' ? { name: part.name } : {}),
        })
      } else {
        throw new SidechatError('bad-request', 'invalid content block')
      }
    }
    if (parts.every((p) => p.type !== 'text')) {
      // Content must carry at least one text block (image-only prompts unsupported).
      throw new SidechatError('bad-request', 'content must include text')
    }
    return parts
  }

  /** Promote browser base64 images to durable references; append hidden guidance/reference blocks. */
  const durableContent = async (parts: PromptContentPart[], lookupEnabled: boolean, extraBlocks: ContentBlock[] = []): Promise<ContentBlock[]> => {
    const limits = ctx.attachments.imageLimits
    const images = parts.filter((p) => p.type === 'image')
    if (images.length > limits.maxImagesPerMessage) {
      throw new SidechatError('too-many-images', `prompt exceeds the ${limits.maxImagesPerMessage}-image limit`, 400)
    }
    const blocks: ContentBlock[] = []
    for (const part of parts) {
      if (part.type === 'text') {
        blocks.push({ type: 'text', text: part.text })
      } else {
        const data = decodeBase64(part.data)
        try {
          await ctx.attachments.validateImage({ data, mediaType: part.mediaType, ...(part.name === undefined ? {} : { name: part.name }) })
          const attachment = await ctx.attachments.saveImage({ data, mediaType: part.mediaType, ...(part.name === undefined ? {} : { name: part.name }) })
          blocks.push({ type: 'image', attachment })
        } catch (error) {
          // The attachment store rejects a malformed/oversized image with its
          // own error type; report it as a client-side bad request (400) rather
          // than an unexplained host fault (500).
          throw new SidechatError('bad-image', error instanceof Error ? error.message : String(error), 400)
        }
      }
    }
    blocks.push(...extraBlocks)
    blocks.push({ type: 'text', text: lookupEnabled ? LOOKUP_GUIDANCE : NO_LOOKUP_GUIDANCE })
    return blocks
  }

  /** Resolve the live launching agent (the side chat's durable parent must be live to start/continue). */
  const parentOf = (parentSessionId: string): SideAgent => {
    const parent = ctx.agents.get(parentSessionId)
    if (parent === undefined) {
      throw new SidechatError('parent-unavailable', 'the launching conversation is not live; reopen it to start or continue a side chat', 409)
    }
    return parent
  }

  /**
   * The launching conversation's NEXT-STEP model choice.
   *
   * DSH 0.2.2-alpha.3 keeps a durable selection on the agent (`agent.model`), and a
   * model switch recorded in the main conversation applies from the next step,
   * while `session.requestHeader()` still reports the previous request. Reading
   * the durable choice first is what makes a side chat launched right after a
   * switch inherit the newly selected model; older runtimes expose no `model`
   * and fall back to the request header, then to the agent's own options.
   */
  const parentRoute = (parent: SideAgent): { provider: string; model: string; reasoningEffort?: string } => {
    const selected = parent.model?.current?.()
    const config = parent.session.requestHeader?.()?.config
    const effort = selected?.reasoningEffort ?? config?.reasoningEffort
    return {
      provider: selected?.provider ?? config?.provider ?? parent.options.provider ?? '',
      model: selected?.model ?? config?.model ?? parent.options.model ?? '',
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }
  }

  /** The parent conversation's current model selection (for staged-mode display). */
  const inherit = (payload: unknown): { provider: string; model: string; reasoningEffort?: string } => {
    const parentSessionId = requireString(payload, 'parentSessionId')
    return parentRoute(parentOf(parentSessionId))
  }

  /** Resolve the live side-chat agent behind a childId. */
  const childOf = (childId: string): SideAgent => {
    const record = sideChats.get(childId)
    if (record !== undefined) return record.handle.agent
    const live = ctx.agents.get(childId)
    if (live !== undefined) return live
    throw new SidechatError('child-unavailable', `side chat "${childId}" is not live`, 409)
  }

  /** Resolve the live side-chat session (for permission writes). */
  const sessionOf = (childId: string): SideSession => {
    const child = childOf(childId)
    const session = ctx.sessions.get(childId) ?? child.session
    if (session === undefined) throw new SidechatError('child-unavailable', `side chat "${childId}" has no session`, 409)
    return session
  }

  /** List the host slash commands available to one side-chat agent. */
  const commands = (payload: unknown): { commands: Array<{ name: string; description: string }> } => {
    const childId = requireString(payload, 'childId')
    const child = childOf(childId)
    return { commands: ctx.commands.list(child).map((c) => ({ name: c.name, description: c.description })) }
  }

  /** Execute one host slash command against a side-chat agent. */
  const command = async (payload: unknown): Promise<{ executed: boolean }> => {
    const childId = requireString(payload, 'childId')
    const line = requireString(payload, 'line')
    const child = childOf(childId)
    const result = await ctx.commands.execute(child, line, [], new AbortController().signal)
    return { executed: result !== undefined }
  }

  /**
   * Read a side chat's event log through the session-query service. DSH 0.1.6
   * deprecated the Session's synchronous event getters (`snapshotEvents`,
   * `eventAt`, `ownEvents`); `readSession` is the live-preferred asynchronous
   * read that supersedes them, and the transcript routes already use it.
   */
  const sessionEvents = async (sessionId: string): Promise<readonly SideSessionEvent[]> =>
    (await ctx.sessionQuery.readSession(sessionId)).events

  /** Fold one side-chat agent's plan/goal state for its composer chrome. */
  const state = async (payload: unknown): Promise<{ plan: { active: boolean; pending: boolean }; goal: { id: string; objective: string } | null }> => {
    const childId = requireString(payload, 'childId')
    childOf(childId)
    const events = await sessionEvents(childId)
    // Plan fold mirrors dsh-plan-mode's `plan` projection.
    let planActive = false
    let planWanted: boolean | null = null
    // Goal fold mirrors dsh-goal's last-wins `goal/change` projection.
    let goal: { id: string; objective: string } | null = null
    for (const event of events) {
      const data = event.data as Record<string, unknown>
      if (event.type === 'command/run' && data.name === 'plan') {
        if (data.args === undefined) continue
        const wanted = String(data.args).trim() !== 'off'
        if (wanted !== planWanted) planWanted = wanted
      } else if (event.type === 'plan/mode') {
        planActive = data.active === true
        planWanted = null
      } else if (event.type === 'goal/change') {
        if (data.operation === 'clear') {
          goal = null
        } else if (data.goal !== null && typeof data.goal === 'object') {
          const g = data.goal as Record<string, unknown>
          if (typeof g.id === 'string' && typeof g.objective === 'string') {
            goal = { id: g.id, objective: g.objective }
          }
        }
      }
    }
    return {
      plan: { active: planActive, pending: planWanted !== null && planWanted !== planActive },
      goal,
    }
  }

  /**
   * Serialize one side chat's archive/unarchive writes. Both registry calls go
   * through the host registry's own operation queue, so enqueueing them in call
   * order is what decides the final state; this chain keeps that order stable
   * when a settling turn and a new delivery overlap.
   */
  const visibilityQueue = new Map<string, Promise<void>>()
  const queueVisibility = (childId: string, op: () => Promise<void>): Promise<void> => {
    const previous = visibilityQueue.get(childId) ?? Promise.resolve()
    const next = previous.then(op, op)
    visibilityQueue.set(childId, next.then(() => {}, () => {}))
    return next
  }

  /**
   * Restore one side chat's session before a turn. Registries older than the
   * 0.1.7 gate have no `unarchiveSession` (and need none): there the archive
   * simply stays in place for the whole turn. A failed restore propagates: the
   * caller must not deliver a prompt the gate will answer with `blocked`.
   */
  const unarchiveChild = (childId: string): Promise<void> => {
    const unarchive = ctx.workspaceRegistry.unarchiveSession
    if (unarchive === undefined) return archiveChild(childId)
    return queueVisibility(childId, () => unarchive.call(ctx.workspaceRegistry, childId))
  }

  /**
   * Hide one side chat's session again once its agent has settled. Best-effort:
   * a registry that reports the session active (or refuses the write) only
   * leaves it visible until the next settle, never breaks a turn.
   */
  const archiveChild = (childId: string): Promise<void> => {
    return queueVisibility(childId, () => ctx.workspaceRegistry.archiveSession(childId)).catch(() => {})
  }

  /** Record one delivered message's lookup switch, bounded while turns queue. */
  const rememberPermission = (record: SidechatRecord, messageId: string, lookupEnabled: boolean): void => {
    record.messagePermissions.set(messageId, lookupEnabled)
    while (record.messagePermissions.size > 256) {
      const oldest = record.messagePermissions.keys().next().value
      if (oldest === undefined) break
      record.messagePermissions.delete(oldest)
    }
  }

  /** Count one settled turn and re-archive the session when the last one ends. */
  const settleTurn = (record: SidechatRecord): void => {
    if (record.pendingTurns > 0) record.pendingTurns -= 1
    if (record.pendingTurns > 0) return
    record.messagePermissions.clear()
    void archiveChild(record.childId)
  }

  /**
   * Host-side authorization for the scoped parent-context tool. The tool has
   * no session argument: only the live side-chat agent's own record fixes the
   * parent, and the open turn's claimed user-message id fixes the lookup flag.
   * Any mismatch, missing turn or unreadable child log fails closed.
   */
  const authorizeParentLookup = async (childId: string, expectedParentId: string, exec: { agent?: unknown }): Promise<string> => {
    const agent = exec.agent as SideAgent | undefined
    const record = sideChats.get(childId)
    if (agent === undefined || record === undefined || record.handle.agent !== agent || record.parentSessionId !== expectedParentId) {
      throw new Error('parent session lookup is not available for this agent')
    }
    if (!record.parentSync.lookupEnabled) throw new Error('parent session lookup is disabled for this turn')
    if (expectedParentId === '' || expectedParentId === childId) {
      throw new Error('parent conversation is unavailable')
    }
    let activeMessageIds: string[]
    try {
      activeMessageIds = activeTurnUserMessageIds((await ctx.sessionQuery.readSession(childId)).events)
    } catch {
      throw new Error('parent session lookup is not available for this turn')
    }
    if (activeMessageIds.length === 0) {
      throw new Error('parent session lookup is not available for this turn')
    }
    if (!activeMessageIds.every((messageId) => record.messagePermissions.get(messageId) === true)) {
      throw new Error('parent session lookup is disabled for this turn')
    }
    return record.parentSessionId
  }

  const throwIfParentReadAborted = (signal?: AbortSignal): void => {
    if (signal?.aborted === true) throw new Error('parent conversation read aborted')
  }

  /** Race a capability read against an abort signal without requiring newer APIs. */
  const abortableRead = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal === undefined) return promise
    if (signal.aborted) return Promise.reject(new Error('parent conversation read aborted'))
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort)
        reject(new Error('parent conversation read aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
        (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  /**
   * Cheap change token for a parent session without reading its event body.
   * Live sessions expose createdAt + current seq; persisted/cold sessions use
   * the optional sessionPersistence metadata revision (file size/time identity,
   * no session activation). If neither is available, return undefined so the
   * reader falls back to a full sessionQuery.readSession.
   */
  const parentRevisionForLookup = async (parentSessionId: string, signal?: AbortSignal): Promise<string | undefined> => {
    throwIfParentReadAborted(signal)
    const session = ctx.agents.get(parentSessionId)?.session ?? ctx.sessions.get(parentSessionId)
    if (session !== undefined) {
      const seq = (session as { seq?: unknown }).seq
      if (typeof seq === 'number' && Number.isFinite(seq)) {
        const createdAt = (session as { header?: { createdAt?: unknown } }).header?.createdAt
        return `live:${parentSessionId}:${typeof createdAt === 'number' ? createdAt : 'unknown'}:${seq}`
      }
    }
    const persistence = ctx.get('sessionPersistence') as { stat?: (id: string) => Promise<{ revision?: unknown } | undefined> } | undefined
    if (typeof persistence?.stat === 'function') {
      try {
        const observed = await abortableRead(persistence.stat(parentSessionId), signal)
        throwIfParentReadAborted(signal)
        if (observed !== undefined && typeof observed.revision === 'string' && observed.revision !== '') {
          return `cold:${parentSessionId}:${observed.revision}`
        }
      } catch (error) {
        if (signal?.aborted === true) throw error
        // Fall through to the full read; a failed stat must not block lookup.
      }
    }
    return undefined
  }

  /** Read the verified parent through sessionQuery only (never wake or write it). */
  const readParentForLookup = async (parentSessionId: string, signal?: AbortSignal): Promise<{ events: readonly SideSessionEvent[]; inheritedEventCount?: number }> => {
    throwIfParentReadAborted(signal)
    let snapshot: { session?: { id?: unknown }; events?: unknown; inheritedEventCount?: unknown }
    try {
      snapshot = await abortableRead(ctx.sessionQuery.readSession(parentSessionId), signal) as { session?: { id?: unknown }; events?: unknown; inheritedEventCount?: unknown }
    } catch (error) {
      if (signal?.aborted === true) throw error
      throw new Error('parent conversation is unavailable')
    }
    throwIfParentReadAborted(signal)
    if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.events)) {
      throw new Error('parent conversation is unavailable')
    }
    if (snapshot.session !== undefined && typeof snapshot.session.id === 'string' && snapshot.session.id !== parentSessionId) {
      throw new Error('parent conversation is unavailable')
    }
    return {
      events: snapshot.events as SideSessionEvent[],
      ...(typeof snapshot.inheritedEventCount === 'number' ? { inheritedEventCount: snapshot.inheritedEventCount } : {}),
    }
  }

  /** Serialize sync preparation, delivery and cursor commit per side chat. */
  const serializeParentSync = <T>(record: SidechatRecord, task: () => Promise<T>): Promise<T> => {
    const previous = record.syncTail ?? Promise.resolve()
    const result = previous.then(task, task)
    record.syncTail = result.then(() => {}, () => {})
    return result
  }

  const parentSyncAccess = (record: SidechatRecord): { lookupEnabled: boolean; syncEnabled: boolean } => ({
    lookupEnabled: record.parentSync.lookupEnabled,
    syncEnabled: record.parentSync.syncEnabled,
  })

  const isParentSyncCurrent = (record: SidechatRecord, generation: number): boolean => {
    return record.disposed !== true
      && record.parentSync.generation === generation
      && record.parentSync.lookupEnabled
  }

  const isParentLookupCurrent = (record: SidechatRecord, generation: number): boolean => {
    return record.disposed !== true
      && record.parentSync.lookupGeneration === generation
      && record.parentSync.lookupEnabled
  }

  const isParentSyncCancelled = (record: SidechatRecord, cancelEpoch: number): boolean => {
    return record.disposed === true || record.syncCancelled === true || record.cancelEpoch !== cancelEpoch
  }

  const abortParentSync = (record: SidechatRecord): void => {
    record.syncAbort?.abort()
  }

  const abortLookupReads = (record: SidechatRecord, resetForFutureTurns: boolean): void => {
    record.lookupAbort?.abort()
    record.lookupAbort = resetForFutureTurns && record.parentSync.lookupEnabled ? new AbortController() : undefined
  }

  /**
   * One synchronous live-session observation supplies BOTH cursor and revision.
   * Reading seq and revision across separate awaits could save an old cursor with
   * a newer revision and permanently skip the message appended between them.
   */
  const liveParentSyncPosition = (parentSessionId: string): { throughSeq: number; revision: string } | undefined => {
    const session = ctx.agents.get(parentSessionId)?.session ?? ctx.sessions.get(parentSessionId)
    const seq = (session as { seq?: unknown } | undefined)?.seq
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return undefined
    const createdAt = (session as { header?: { createdAt?: unknown } }).header?.createdAt
    return {
      throughSeq: seq - 1,
      revision: `live:${parentSessionId}:${typeof createdAt === 'number' ? createdAt : 'unknown'}:${seq}`,
    }
  }

  const emptyParentSnapshotAnalysis = (throughSeq = -1): ParentSnapshotAnalysis => ({
    throughSeq,
    sequenceOk: true,
    gaps: [],
    duplicateSeqs: [],
    shadowedUserSeqs: [],
    unknownSurfaceSeqs: [],
    invalid: false,
  })

  const commitParentSyncBaseline = (
    record: SidechatRecord,
    generation: number,
    analysis: Pick<ParentSnapshotAnalysis, 'throughSeq'>,
    revision: string | undefined,
  ): boolean => {
    if (!isParentSyncCurrent(record, generation)) return false
    record.parentSync = {
      ...record.parentSync,
      scannedThroughSeq: analysis.throughSeq,
      lastObservedRevision: revision,
      needsRebaseline: false,
    }
    return true
  }

  /** Establish a fresh boundary without injecting any pre-enable history. */
  const establishParentSyncBaseline = async (record: SidechatRecord, generation: number, signal?: AbortSignal): Promise<boolean> => {
    if (!isParentSyncCurrent(record, generation)) return false
    const live = liveParentSyncPosition(record.parentSessionId)
    if (live !== undefined) {
      return commitParentSyncBaseline(record, generation, { throughSeq: live.throughSeq }, live.revision)
    }
    try {
      const before = await parentRevisionForLookup(record.parentSessionId, signal)
      if (!isParentSyncCurrent(record, generation)) return false
      const snapshot = await readParentForLookup(record.parentSessionId, signal)
      if (!isParentSyncCurrent(record, generation)) return false
      const after = await parentRevisionForLookup(record.parentSessionId, signal)
      if (!isParentSyncCurrent(record, generation)) return false
      const analysis = analyzeParentSnapshot(snapshot.events)
      // A cold read is not atomic with its metadata revision. Only retain the
      // revision when both observations match; otherwise force a later re-read.
      return commitParentSyncBaseline(record, generation, analysis, before === after ? before : undefined)
    } catch {
      if (isParentSyncCurrent(record, generation)) record.parentSync.needsRebaseline = true
      return false
    }
  }

  interface LoadedParentSyncSnapshot {
    events: readonly ParentEvent[]
    analysis: ParentSnapshotAnalysis
    revision?: string
    unchanged?: boolean
  }

  /** Read or reuse one verified parent snapshot, aborting stale async results. */
  const readParentSyncSnapshot = async (
    record: SidechatRecord,
    generation: number,
    force = false,
    signal?: AbortSignal,
  ): Promise<LoadedParentSyncSnapshot | undefined> => {
    if (!isParentSyncCurrent(record, generation)) return undefined
    let revision: string | undefined
    try {
      revision = await parentRevisionForLookup(record.parentSessionId, signal)
    } catch {
      return undefined
    }
    if (!isParentSyncCurrent(record, generation)) return undefined
    if (!force && revision !== undefined && revision === record.parentSync.lastObservedRevision) {
      return { events: [], analysis: emptyParentSnapshotAnalysis(), revision, unchanged: true }
    }
    if (revision !== undefined) {
      const hit = parentEventCache.getCachedSnapshot(record.parentSessionId, revision)
      if (hit !== undefined) {
        return isParentSyncCurrent(record, generation) ? { ...hit, revision } : undefined
      }
    }
    let snapshot: { events: readonly SideSessionEvent[]; inheritedEventCount?: number }
    try {
      snapshot = await readParentForLookup(record.parentSessionId, signal)
    } catch {
      return undefined
    }
    if (!isParentSyncCurrent(record, generation)) return undefined
    try {
      const after = await parentRevisionForLookup(record.parentSessionId, signal)
      if (after !== revision) return undefined
    } catch {
      return undefined
    }
    if (!isParentSyncCurrent(record, generation)) return undefined
    const analysis = analyzeParentSnapshot(snapshot.events)
    const events = parentEventCache.get(record.parentSessionId, snapshot, revision)
    return { events, analysis, revision }
  }

  interface PreparedParentSync {
    block?: ParentSyncBlock
    commit?: () => void
  }

  /** Prepare one bounded hidden delta; cursor changes commit only after delivery. */
  const prepareParentSync = async (record: SidechatRecord, generation: number, signal?: AbortSignal): Promise<PreparedParentSync> => {
    const state = record.parentSync
    const snapshot = await readParentSyncSnapshot(record, generation, state.needsRebaseline || state.scannedThroughSeq === undefined, signal)
    if (snapshot === undefined || snapshot.unchanged === true || !isParentSyncCurrent(record, generation)) return {}
    const cursor = state.scannedThroughSeq
    if (cursor === undefined || state.needsRebaseline || !parentSyncContinuitySafe(snapshot.analysis, cursor)) {
      return {
        commit: () => { commitParentSyncBaseline(record, generation, snapshot.analysis, snapshot.revision) },
      }
    }
    const candidates = parentSyncCandidates(snapshot.events, cursor)
    const block = buildParentSyncBlock(candidates)
    const commit = (): void => {
      if (!isParentSyncCurrent(record, generation)) return
      record.parentSync = {
        ...record.parentSync,
        scannedThroughSeq: snapshot.analysis.throughSeq,
        lastObservedRevision: snapshot.revision,
        needsRebaseline: false,
      }
    }
    if (block === undefined) return candidates.length === 0 ? { commit } : {}
    return { block, commit }
  }

  /** A lookup-off message disables future auto-sync but keeps per-message tool grants isolated. */
  const disableParentSyncForMessage = (record: SidechatRecord): void => {
    record.parentSync = {
      ...record.parentSync,
      syncEnabled: false,
    }
  }

  /** Explicit access change from the UI; closes revoke active and queued tool grants. */
  const setParentAccess = async (payload: unknown): Promise<{ lookupEnabled: boolean; syncEnabled: boolean }> => {
    const childId = requireString(payload, 'childId')
    const lookupEnabled = requireBoolean(payload, 'lookupEnabled')
    const syncEnabled = requireBoolean(payload, 'syncEnabled')
    if (!lookupEnabled && syncEnabled) throw new SidechatError('bad-request', 'parent sync requires lookup access')
    childOf(childId)
    const record = sideChats.get(childId)
    if (record === undefined) throw new SidechatError('child-unavailable', `side chat "${childId}" is not live`, 409)
    const previous = record.parentSync
    if (!lookupEnabled) {
      record.parentSync = {
        ...previous,
        lookupEnabled: false,
        syncEnabled: false,
        generation: previous.generation + 1,
        lookupGeneration: previous.lookupGeneration + 1,
        syncGeneration: previous.syncGeneration + 1,
        needsRebaseline: true,
      }
      for (const messageId of record.messagePermissions.keys()) record.messagePermissions.set(messageId, false)
      abortParentSync(record)
      abortLookupReads(record, false)
      return parentSyncAccess(record)
    }
    if (!previous.lookupEnabled) record.lookupAbort = new AbortController()
    // A retry after a lost response may look like an already-enabled switch.
    // Always begin at the new, explicit consent boundary.
    if (syncEnabled) {
      const generation = previous.generation + 1
      record.parentSync = {
        ...previous,
        lookupEnabled: true,
        syncEnabled: true,
        generation,
        lookupGeneration: previous.lookupGeneration + (previous.lookupEnabled ? 0 : 1),
        syncGeneration: previous.syncGeneration + 1,
        needsRebaseline: true,
      }
      abortParentSync(record)
      const live = liveParentSyncPosition(record.parentSessionId)
      if (live !== undefined) {
        commitParentSyncBaseline(record, generation, { throughSeq: live.throughSeq }, live.revision)
      } else {
        await serializeParentSync(record, async () => {
          const controller = new AbortController()
          record.syncAbort = controller
          try {
            await establishParentSyncBaseline(record, generation, controller.signal)
          } finally {
            if (record.syncAbort === controller) record.syncAbort = undefined
          }
        })
      }
      return parentSyncAccess(record)
    }
    const changed = previous.lookupEnabled !== lookupEnabled || previous.syncEnabled !== syncEnabled
    record.parentSync = {
      ...previous,
      lookupEnabled,
      syncEnabled,
      generation: previous.generation + (changed ? 1 : 0),
      lookupGeneration: previous.lookupGeneration + (previous.lookupEnabled ? 0 : 1),
      syncGeneration: previous.syncGeneration + (changed ? 1 : 0),
      needsRebaseline: changed ? true : previous.needsRebaseline,
    }
    if (changed) abortParentSync(record)
    return parentSyncAccess(record)
  }

  /** Hand one prompt to a side chat; stale sync content can fall back to the original question. */
  const deliver = async (
    record: SidechatRecord,
    message: unknown,
    options?: {
      fallback?: unknown
      lookupFallback?: unknown
      isCurrent?: () => boolean
      isCancelled?: () => boolean
      isLookupCurrent?: () => boolean
      onFallback?: (lookupCurrent: boolean) => void
      signal?: AbortSignal
    },
  ): Promise<boolean> => {
    record.pendingTurns += 1
    let deliveredPrimary = false
    try {
      await unarchiveChild(record.childId)
      if (record.disposed === true || record.syncCancelled === true || options?.isCancelled?.() === true) {
        throw new SyncCancelledError()
      }
      const usePrimary = options?.isCurrent?.() ?? true
      if (usePrimary) {
        record.handle.agent.followup(message)
      } else {
        const lookupCurrent = options?.isLookupCurrent?.() === true
        const selected = lookupCurrent ? options?.lookupFallback : options?.fallback
        if (selected === undefined) throw new SyncCancelledError()
        options?.onFallback?.(lookupCurrent)
        record.handle.agent.followup(selected)
      }
      deliveredPrimary = usePrimary
    } catch (error) {
      // Balance the count: the delivery never opened a turn.
      settleTurn(record)
      throw error
    }
    void record.handle.agent.whenIdle().then(() => { settleTurn(record) }, () => { settleTurn(record) })
    return deliveredPrimary
  }

  /** Create one side chat: inherit, record, deliver the first prompt (hidden while idle). */
  const start = async (payload: unknown): Promise<{ childId: string; provider: string; model: string; reasoningEffort?: string; lookupEnabled: boolean; syncEnabled: boolean }> => {
    if (isDisposed()) throw new SidechatError('cancelled', 'plugin unloaded during side chat start', 409)
    const parentSessionId = requireString(payload, 'parentSessionId')
    const content = requireContent(payload)
    const lookupEnabled = optionalBoolean(payload, 'lookupEnabled')
    // A start payload may opt into sync for the NEW chat, but lookup-off always
    // wins and no pre-creation parent history is ever injected.
    const syncEnabled = lookupEnabled && optionalBoolean(payload, 'syncEnabled')
    const parent = parentOf(parentSessionId)
    // Validate and durably store the prompt's images BEFORE the side chat
    // exists: a rejected image must not leave a live, empty side chat (and a
    // persisted record) behind for a request that never ran.
    const blocks = await durableContent(content, lookupEnabled)
    if (isDisposed()) throw new SidechatError('cancelled', 'plugin unloaded during side chat start', 409)

    const record = payload as { provider?: unknown; model?: unknown; reasoningEffort?: unknown; preset?: unknown }
    const inherited = parentRoute(parent)
    const parentConfig = parent.session.requestHeader?.()?.config
    // A client-supplied selection wins over the inherited one (lets the user
    // pick a provider/model before the first send while "send immediately" is off).
    const provider = typeof record.provider === 'string' && record.provider !== '' ? record.provider : inherited.provider
    const model = typeof record.model === 'string' && record.model !== '' ? record.model : inherited.model
    const maxTokens = parentConfig?.maxTokens ?? parent.options.maxTokens
    const explicitEffort = typeof record.reasoningEffort === 'string' && record.reasoningEffort !== '' ? record.reasoningEffort : undefined
    const reasoningEffort = explicitEffort ?? inherited.reasoningEffort
    const cwd = parent.session.header.cwd

    // The mutable ref the agent reads live, so `sidechat.selectModel` takes
    // effect on a later step instead of only after a restart.
    const selection: SideModelSelectionRef = {
      current: {
        provider,
        model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      },
      assembled: undefined,
    }
    const parentCtx = parent.ctx

    const childId = `subchat-${randomUUID()}`
    const handle = await ctx.agents.create({
      sessionId: childId,
      meta: {
        ...(cwd === undefined ? {} : { cwd }),
        parentSession: parentSessionId,
      },
      agentOptions: {
        provider,
        model,
        ...(maxTokens === undefined ? {} : { maxTokens }),
      },
      setup: (agentCtx: Context) => {
        // Inherit the launching conversation's toolset/prompt sections.
        if (parentCtx !== undefined) {
          ctx.agentPresets.composeFrom(agentCtx, parentCtx)
        }
        // Scoped ONLY to this side-chat agent: never register globally and
        // never attach it to the parent or an unrelated child agent.
        try {
          const agentTools = (agentCtx as unknown as {
            tools?: { register?: (definition: unknown, options?: unknown) => unknown }
          }).tools
          if (agentTools !== undefined && typeof agentTools.register === 'function') {
            agentTools.register(createParentContextTool({
              authorize: (exec) => authorizeParentLookup(childId, parentSessionId, exec),
              readParent: readParentForLookup,
              parentRevision: parentRevisionForLookup,
              cache: parentEventCache,
              accessSignal: () => sideChats.get(childId)?.lookupAbort?.signal,
            }))
          }
        } catch (error) {
          console.warn('[dsh-side-chat] parent-context tool registration failed:', error instanceof Error ? error.message : String(error))
        }
        // Model / reasoning-effort are adjustable at runtime.
        //
        // 0.2.2+: the choice is durable on the agent (recorded after creation),
        // and the installer only adds the model-switch notice; a request-config
        // rewrite would now throw against the step's fixed selection.
        if (durableModelSelection) {
          ;(installModelSelection as SideInstallModelSwitchNotice | undefined)?.(agentCtx)
          return
        }
        // 0.2.1: the coupled installer snapshots the selection before prompt
        // assembly delegates and applies the same value to the request config,
        // so a switch made mid-turn lands on a later step instead of assembling
        // the prompt for the inherited model while calling the selected one. An
        // absent effort clears the inherited one, restoring default behavior.
        if (installModelSelection !== undefined) {
          ;(installModelSelection as SideInstallModelSelection)(agentCtx, selection)
          return
        }
        // Fallback for builds without that API: rewrites the request config
        // only, which can split prompt assembly from routing mid-turn.
        agentCtx.on('agent/request', async (_payload: unknown, next: () => Promise<Record<string, unknown>>) => {
          const resolved = await next()
          const sel = selection.current
          if (sel === undefined) return resolved
          const { reasoningEffort: _drop, ...rest } = resolved
          return {
            ...rest,
            provider: sel.provider,
            model: sel.model,
            ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
          }
        })
      },
    })

    if (isDisposed()) {
      try { await handle.dispose() } catch { /* best-effort teardown */ }
      throw new SidechatError('cancelled', 'plugin unloaded during side chat start', 409)
    }

    // Record the inherited/selected route before the first step prepares, so
    // 0.2.2+ runs the side chat on it instead of the options-only fallback.
    recordSelection(handle.agent, selection.current)

    try {
      // Client-supplied preset wins; otherwise inherit the launching
      // conversation's permission preset (skip custom).
      const explicitPreset = typeof record.preset === 'string' && record.preset !== '' ? record.preset : undefined
      const parentPreset = ctx.permissionPresets.current(parent.session)
      const preset = explicitPreset ?? parentPreset
      if (preset !== 'custom') {
        ctx.permissionPresets.set(handle.agent.session, preset)
      }
    } catch (error) {
      console.warn('[dsh-side-chat] permission inherit failed:', error instanceof Error ? error.message : String(error))
    }

    const child: SidechatRecord = {
      childId,
      parentSessionId,
      handle,
      selection,
      createdAt: Date.now(),
      pendingTurns: 0,
      messagePermissions: new Map(),
      cancelEpoch: 0,
      lookupAbort: lookupEnabled ? new AbortController() : undefined,
      parentSync: {
        lookupEnabled,
        syncEnabled,
        generation: 0,
        lookupGeneration: 0,
        syncGeneration: 0,
        needsRebaseline: syncEnabled,
      },
    }
    sideChats.set(childId, child)
    persist()
    const cancelEpoch = child.cancelEpoch
    try {
      if (syncEnabled) {
        const live = liveParentSyncPosition(parentSessionId)
        if (live !== undefined) {
          commitParentSyncBaseline(child, 0, { throughSeq: live.throughSeq }, live.revision)
        } else {
          await serializeParentSync(child, async () => {
            const controller = new AbortController()
            child.syncAbort = controller
            try {
              await establishParentSyncBaseline(child, 0, controller.signal)
            } finally {
              if (child.syncAbort === controller) child.syncAbort = undefined
            }
          })
        }
      }
      if (isParentSyncCancelled(child, cancelEpoch)) throw new SyncCancelledError()
      const lookupGeneration = child.parentSync.lookupGeneration
      const deliveryLookup = lookupEnabled && isParentLookupCurrent(child, lookupGeneration)
      const messageId = randomUUID()
      const message = userMessage(deliveryLookup ? blocks : [...blocks.slice(0, -1), { type: 'text', text: NO_LOOKUP_GUIDANCE }], messageId)
      const fallback = userMessage([...blocks.slice(0, -1), { type: 'text', text: NO_LOOKUP_GUIDANCE }], messageId)
      rememberPermission(child, messageId, deliveryLookup)
      await deliver(child, message, {
        fallback,
        isCurrent: () => child.cancelEpoch === cancelEpoch && isParentLookupCurrent(child, lookupGeneration),
        isCancelled: () => isParentSyncCancelled(child, cancelEpoch),
        onFallback: (lookupCurrent) => { child.messagePermissions.set(messageId, lookupCurrent) },
      })
    } catch (error) {
      if (isParentSyncCancelled(child, cancelEpoch) || error instanceof SyncCancelledError) {
        child.disposed = true
        child.cancelEpoch += 1
        abortParentSync(child)
        abortLookupReads(child, false)
        sideChats.delete(childId)
        try { await child.handle.dispose() } catch { /* best-effort teardown */ }
        persist()
        throw new SidechatError('cancelled', 'side chat start was cancelled', 409)
      }
      throw error
    }
    return {
      childId,
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...parentSyncAccess(child),
    }
  }

  /** Deliver one later message to an existing side chat. */
  const followup = async (payload: unknown): Promise<{ accepted: true }> => {
    const childId = requireString(payload, 'childId')
    const content = requireContent(payload)
    const lookupEnabled = optionalBoolean(payload, 'lookupEnabled')
    const child = childOf(childId)
    const record = sideChats.get(childId)
    if (record === undefined) {
      // A child adopted from the live agent registry (record lost) still needs
      // its archive lifted before a turn it did not create itself. No record
      // means no Host sync state and no automatic parent body injection.
      const message = userMessage(await durableContent(content, lookupEnabled))
      await unarchiveChild(childId)
      child.followup(message)
      void child.whenIdle().then(() => { void archiveChild(childId) }, () => { void archiveChild(childId) })
      return { accepted: true }
    }

    if (!lookupEnabled) disableParentSyncForMessage(record)
    else if (!record.parentSync.lookupEnabled) {
      record.parentSync = { ...record.parentSync, lookupEnabled: true, generation: record.parentSync.generation + 1, lookupGeneration: record.parentSync.lookupGeneration + 1 }
      record.lookupAbort = new AbortController()
    }
    const generation = record.parentSync.generation
    const lookupGeneration = record.parentSync.lookupGeneration
    const syncGeneration = record.parentSync.syncGeneration
    const cancelEpoch = record.cancelEpoch
    const admittedLookup = lookupEnabled && record.parentSync.lookupEnabled
    // A per-message flag may narrow but never expand the Host's grant.
    // Old clients and clients without a confirmed enable cannot inject deltas.
    const admittedSync = admittedLookup && record.parentSync.syncEnabled && optionalBoolean(payload, 'syncEnabled')

    return serializeParentSync(record, async (): Promise<{ accepted: true }> => {
      if (isParentSyncCancelled(record, cancelEpoch)) return { accepted: true }
      const controller = new AbortController()
      record.syncAbort = controller
      record.syncCancelled = false
      try {
        const effectiveLookup = admittedLookup && isParentLookupCurrent(record, lookupGeneration)
        const prepared = effectiveLookup && admittedSync && isParentSyncCurrent(record, generation)
          ? await prepareParentSync(record, generation, controller.signal)
          : {}
        if (isParentSyncCancelled(record, cancelEpoch)) return { accepted: true }
        const current = isParentSyncCurrent(record, generation)
        const guidanceLookup = effectiveLookup
        const extraBlocks: ContentBlock[] = prepared.block === undefined ? [] : [{ type: 'text', text: prepared.block.text }]
        const blocks = await durableContent(content, guidanceLookup, extraBlocks)
        const deliveryLookup = guidanceLookup && isParentLookupCurrent(record, lookupGeneration)
        // 撤销可能发生在附件持久化或解除归档的等待窗口内；fallback 必须从
        // 同一份持久化内容中移除所有同步块，而不能只替换最后一条指导块。
        const baseFallback = blocks.filter((block) => !extraBlocks.includes(block))
        const noLookupBlocks = [...baseFallback]
        noLookupBlocks[noLookupBlocks.length - 1] = { type: 'text', text: NO_LOOKUP_GUIDANCE }
        const lookupBlocks = [...baseFallback]
        lookupBlocks[lookupBlocks.length - 1] = { type: 'text', text: LOOKUP_GUIDANCE }
        const messageId = randomUUID()
        const message = userMessage(blocks, messageId)
        const fallback = userMessage(noLookupBlocks, messageId)
        const lookupFallback = userMessage(lookupBlocks, messageId)
        rememberPermission(record, messageId, deliveryLookup)
        const deliveredPrimary = await deliver(record, message, {
          fallback,
          lookupFallback,
          signal: controller.signal,
          isCurrent: () => record.cancelEpoch === cancelEpoch
            && isParentLookupCurrent(record, lookupGeneration)
            && (prepared.block === undefined || record.parentSync.syncGeneration === syncGeneration),
          isCancelled: () => isParentSyncCancelled(record, cancelEpoch),
          isLookupCurrent: () => isParentLookupCurrent(record, lookupGeneration),
          onFallback: (lookupCurrent) => { record.messagePermissions.set(messageId, lookupCurrent) },
        })
        if (deliveredPrimary && current && isParentSyncCurrent(record, generation)) prepared.commit?.()
        return { accepted: true }
      } catch (error) {
        if (error instanceof SyncCancelledError) return { accepted: true }
        throw error
      } finally {
        if (record.syncAbort === controller) record.syncAbort = undefined
        record.syncCancelled = false
      }
    })
  }

  /** List the side chats launched by one parent conversation. */
  const list = async (payload: unknown): Promise<{ items: Array<{ childId: string; running: boolean; runningSince?: number; lookupEnabled: boolean; syncEnabled: boolean }> }> => {
    const parentSessionId = requireString(payload, 'parentSessionId')
    const items: Array<{ childId: string; running: boolean; runningSince?: number; lookupEnabled: boolean; syncEnabled: boolean }> = []
    for (const record of sideChats.values()) {
      if (record.parentSessionId !== parentSessionId) continue
      const agent = record.handle.agent
      // "Running" follows the agent's live lifecycle status — the dominant
      // signal the main conversation uses — so the composer flips to the stop
      // button the moment the driver wakes for thinking/streaming, instead of
      // waiting for a durable turn/start to land in the log. A settled driver
      // is always 'idle' again, so a finished turn can never leave the panel
      // stuck on "thinking". Hosts that do not surface the status getter fall
      // back to the open-turn event scan.
      const status = (agent as { status?: string }).status
      const statusRunning = status === 'running'
      // Only the status-less fallback pays for a log read.
      const eventRunningSince = status === undefined ? openTurnStart(await sessionEvents(record.childId)) : undefined
      const running = statusRunning || (status === undefined && eventRunningSince !== undefined)
      const runningSince = running ? (eventRunningSince ?? Date.now()) : undefined
      items.push({
        childId: record.childId,
        running,
        ...parentSyncAccess(record),
        ...(runningSince !== undefined ? { runningSince } : {}),
      })
    }
    return { items }
  }

  /** Interrupt the active side chat's current turn (user-initiated stop). */
  const stop = (payload: unknown): { accepted: true } => {
    const childId = requireString(payload, 'childId')
    const child = childOf(childId)
    const record = sideChats.get(childId)
    if (record !== undefined) {
      record.cancelEpoch += 1
      if (record.syncAbort !== undefined) record.syncCancelled = true
      abortParentSync(record)
      abortLookupReads(record, true)
    }
    child.cancel({ kind: 'user' })
    return { accepted: true }
  }

  /** Fold one side chat's transcript. */
  const history = async (payload: unknown): Promise<{ messages: Array<{ role: 'user' | 'assistant'; blocks: TranscriptBlock[] }> }> => {
    const childId = requireString(payload, 'childId')
    let events: readonly SideSessionEvent[]
    try {
      events = (await ctx.sessionQuery.readSession(childId)).events
    } catch (error) {
      // A side chat whose session is gone (deleted, disposed, or an id from a
      // previous run) is a client-side absence, not a host fault.
      throw new SidechatError('not-found', error instanceof Error ? error.message : String(error), 404)
    }
    return { messages: foldTranscript(events) }
  }

  /** The deployment-resolved image policy (for client-side fast-path checks). */
  const limits = (): { mediaTypes: string[]; maxImageBytes: number; maxImagesPerMessage: number; maxMessageImageBytes: number; maxImagePixels: number; maxImageDimension?: number } => {
    const l = ctx.attachments.imageLimits
    return {
      mediaTypes: [...l.mediaTypes],
      maxImageBytes: l.maxImageBytes,
      maxImagesPerMessage: l.maxImagesPerMessage,
      maxMessageImageBytes: l.maxMessageImageBytes,
      maxImagePixels: l.maxImagePixels,
      // Added in 0.1.6; earlier lines leave it absent so the client skips the check.
      ...(l.maxImageDimension === undefined ? {} : { maxImageDimension: l.maxImageDimension }),
    }
  }

  /** Read one durable image's bytes for transcript rendering. */
  const attachment = async (payload: unknown): Promise<{ mediaType: string; data: string }> => {
    const childId = requireString(payload, 'childId')
    const attachmentId = requireString(payload, 'attachmentId')
    const snapshot = await ctx.sessionQuery.readSession(childId)
    for (const message of foldTranscript(snapshot.events)) {
      for (const block of message.blocks) {
        if (block.type === 'image' && block.ref.attachmentId === attachmentId) {
          const stored = await ctx.attachments.readImage(block.ref)
          return { mediaType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') }
        }
      }
    }
    throw new SidechatError('not-found', `image "${attachmentId}" not found`, 404)
  }

  /** Adjust one side chat's model / reasoning-effort. */
  const selectModel = (payload: unknown): { accepted: true } => {
    const childId = requireString(payload, 'childId')
    const provider = requireString(payload, 'provider')
    const model = requireString(payload, 'model')
    const record = sideChats.get(childId)
    if (record === undefined) throw new SidechatError('child-unavailable', `side chat "${childId}" is not live`, 409)
    const reasoningEffort = (payload as Record<string, unknown> | null)?.reasoningEffort
    // Replace the whole object so the coupled listeners never observe a
    // half-written selection (provider switched, model still inherited).
    record.selection.current = {
      provider,
      model,
      ...(typeof reasoningEffort === 'string' && reasoningEffort !== '' ? { reasoningEffort } : {}),
    }
    // 0.2.2+: log the durable choice for the next step. The 0.2.1 line reads
    // the mutable ref through its coupled listeners instead.
    recordSelection(record.handle.agent, record.selection.current)
    return { accepted: true }
  }

  /** Adjust one side chat's permission preset. */
  const selectPermission = (payload: unknown): { accepted: true } => {
    const childId = requireString(payload, 'childId')
    const presetName = requireString(payload, 'presetName')
    const session = sessionOf(childId)
    ctx.permissionPresets.set(session, presetName)
    return { accepted: true }
  }

  /** Close one side chat (tears down its agent and session). */
  const dispose = async (payload: unknown): Promise<{ accepted: true }> => {
    const childId = requireString(payload, 'childId')
    const record = sideChats.get(childId)
    if (record !== undefined) {
      record.disposed = true
      record.cancelEpoch += 1
      record.parentSync.generation += 1
      record.parentSync.lookupGeneration += 1
      abortParentSync(record)
      abortLookupReads(record, false)
      sideChats.delete(childId)
      try {
        await record.handle.dispose()
      } catch (error) {
        console.warn('[dsh-side-chat] dispose failed:', error instanceof Error ? error.message : String(error))
      }
      persist()
    }
    return { accepted: true }
  }

  /** Summarize one piece of text with the side chat's (inherited) model. */
  const summarize = async (payload: unknown): Promise<{ summary: string }> => {
    const parentSessionId = requireString(payload, 'parentSessionId')
    const text = requireString(payload, 'text')
    const record = payload as { provider?: unknown; model?: unknown; reasoningEffort?: unknown; locale?: unknown }

    // Inherit the launching conversation's model unless the client supplied one.
    const inherited = parentRoute(parentOf(parentSessionId))
    const provider = typeof record.provider === 'string' && record.provider !== '' ? record.provider : inherited.provider
    const model = typeof record.model === 'string' && record.model !== '' ? record.model : inherited.model
    if (provider === '' || model === '') {
      throw new SidechatError('bad-request', 'no model available for summarization')
    }
    const reasoningEffort = typeof record.reasoningEffort === 'string' && record.reasoningEffort !== '' ? record.reasoningEffort : inherited.reasoningEffort

    const locale = typeof record.locale === 'string' && record.locale === 'en' ? 'en' : 'zh'
    const prompt = locale === 'en'
      ? `Summarize the following content concisely. Keep the key points and output only the summary:\n\n${text}`
      : `请对以下内容做简明扼要的摘要，保留关键信息，只输出摘要本身：\n\n${text}`

    const chunks = ctx.llm.stream({
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      maxTokens: 1024,
      messages: [{
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      }],
    })

    let summary = ''
    for await (const chunk of chunks) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        summary += chunk.text
      }
    }
    const trimmed = summary.trim()
    if (trimmed === '') {
      throw new SidechatError('summarize-empty', 'the model returned no summary', 502)
    }
    return { summary: trimmed }
  }

  /** Inject one piece of text into the main conversation as a collapsed context row. */
  const inject = (payload: unknown): { accepted: true } => {
    const parentSessionId = requireString(payload, 'parentSessionId')
    const text = requireString(payload, 'text')
    const record = payload as { summary?: unknown }
    const summary = typeof record.summary === 'string' && record.summary.trim() !== '' ? record.summary.trim() : '从侧边聊天带回'
    const parent = parentOf(parentSessionId)
    parent.inject({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      // V4 rejects the retired { kind: 'plugin', plugin: ... } wrapper.
      // Match the identity assigned to historical messages by V3→V4 migration.
      source: { kind: 'plugin:dsh-side-chat', form: 'notice', summary },
    })
    return { accepted: true }
  }

  /** Full model directory: provider groups → models → reasoning efforts. */
  const directory = async (): Promise<{
    groups: Array<{
      id: string
      name: string
      models: Array<{
        id: string
        name: string
        description?: string
        reasoning?: { efforts: Array<{ id: string; name: string }>; defaultEffort?: string }
      }>
    }>
  }> => {
    const providers = ctx.llm.listProviders()
    const groups: Array<{
      id: string
      name: string
      models: Array<{
        id: string
        name: string
        description?: string
        reasoning?: { efforts: Array<{ id: string; name: string }>; defaultEffort?: string }
      }>
    }> = []
    for (const provider of providers) {
      const listed = await ctx.llm.listModels(provider.id)
      const models: Array<{
        id: string
        name: string
        description?: string
        reasoning?: { efforts: Array<{ id: string; name: string }>; defaultEffort?: string }
      }> = []
      for (const model of listed) {
        const entry: {
          id: string
          name: string
          description?: string
          reasoning?: { efforts: Array<{ id: string; name: string }>; defaultEffort?: string }
        } = {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
        }
        try {
          const info = await ctx.llm.resolveModelInfo(provider.id, model.id)
          if (info.reasoning !== undefined) {
            entry.reasoning = {
              efforts: info.reasoning.efforts.map((e) => ({ id: e.id, name: e.name })),
              ...(info.reasoning.defaultEffort === undefined ? {} : { defaultEffort: info.reasoning.defaultEffort }),
            }
          }
        } catch {
          // A model whose metadata fails still lists, just without effort levels.
        }
        models.push(entry)
      }
      groups.push({ id: provider.id, name: provider.name, models })
    }
    return { groups }
  }

  /** Permission-preset options for the side-chat selector. */
  const permissions = (): { options: Array<{ value: string; name: string; description?: string }>; current: string } => {
    const presets = ctx.permissionPresets
    const toOption = (o: SidePresetOption): { value: string; name: string; description?: string } => ({
      value: o.value,
      name: o.name,
      ...(o.description === undefined ? {} : { description: o.description }),
    })
    // 0.1.6 split the combined `selectFor(knobState)` into a process-level
    // `catalog()` plus a separate current value. Prefer the new face and fall
    // back to the old one so both release lines serve this route.
    const catalog = presets.catalog
    if (typeof catalog === 'function') {
      return {
        options: catalog.call(presets).options.map(toOption),
        current: presets.defaultPreset ?? 'custom',
      }
    }
    const selectFor = presets.selectFor
    if (typeof selectFor === 'function') {
      const select = selectFor.call(presets, {})
      return {
        options: select.options.map(toOption),
        current: select.currentValue,
      }
    }
    throw new SidechatError('permissions-unavailable', 'the permission-presets service exposes neither catalog() nor selectFor()', 503)
  }

  return {
    'sidechat.start': start,
    'sidechat.followup': followup,
    'sidechat.setParentAccess': setParentAccess,
    'sidechat.list': list,
    'sidechat.history': history,
    'sidechat.stop': stop,
    'sidechat.selectModel': selectModel,
    'sidechat.selectPermission': selectPermission,
    'sidechat.summarize': summarize,
    'sidechat.inject': inject,
    'sidechat.directory': directory,
    'sidechat.permissions': permissions,
    'sidechat.limits': limits,
    'sidechat.attachment': attachment,
    'sidechat.inherit': inherit,
    'sidechat.commands': commands,
    'sidechat.command': command,
    'sidechat.state': state,
    'sidechat.dispose': dispose,
    // Side-chat preferences (settings service optional; absent → undefined).
    'settings.get': () => {
      const settings = getSettings()
      return settings?.get() ?? { value: undefined, revision: undefined }
    },
    'settings.update': async (payload: unknown) => {
      const settings = getSettings()
      if (settings === undefined) {
        throw new SidechatError('settings-rejected', 'the settings service is not mounted in this deployment', 503)
      }
      const record = payload as { patch?: unknown; expectedRevision?: unknown } | null
      const patch = record?.patch
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new SidechatError('bad-request', 'patch must be a plain object')
      }
      const expectedRevision = typeof record?.expectedRevision === 'number' ? record.expectedRevision : undefined
      try {
        return await settings.update(patch as Record<string, unknown>, expectedRevision)
      } catch (error) {
        if (error instanceof SettingsConflictError) {
          throw new SidechatError('settings-conflict', error.message, 409)
        }
        throw new SidechatError('settings-rejected', error instanceof Error ? error.message : String(error), 400)
      }
    },
  }
}

/**
 * The Loader entry that owns a fiber, as the Loader records it. The owning
 * entry lives on the FIBER (`fiber.entry = fiber.parent[Entry.key]` in
 * cordis-plugin-loader), never as a plain `ctx.entry`; `Entry.options.id` is
 * the raw configured id and `Entry.id` the nested-qualified one, and the
 * settings service keys namespaces by the raw one
 * (`configEditor.entries().find(row => row.options.id === ns)`).
 */
interface SideEntryOwner {
  entry?: { id?: string; options?: { id?: string } }
}

/** One configured Loader row, as much of it as this plugin reads. */
interface SideLoaderEntry {
  options?: {
    id?: string
    name?: string
    config?: unknown
  }
}

/** The loader face this plugin needs (own-entry lookup + trust authorities). */
interface SideLoaderFace {
  locate?: (fiber?: unknown) => string | undefined
  entries?: () => Iterable<SideLoaderEntry>
}

/** The `webStartup` service face (invocation values DSH resolves from flags). */
interface SideWebStartupFace {
  trustedHosts?: unknown
}

/**
 * Resolve this plugin's settings namespace: the Loader entry id that owns the
 * running fiber. Both reads are defensive because this package builds against
 * its own cordis, so the upstream `Fiber.entry` augmentation is not visible
 * here. `undefined` (no owning entry, e.g. a bare programmatic mount) leaves
 * the settings face unbound: the plugin still runs, only its preferences stay
 * unavailable instead of being written to a namespace nobody owns.
 */
function settingsNamespaceOf(ctx: Context): string | undefined {
  const owner = (ctx.fiber as SideEntryOwner | undefined)?.entry
  const fromFiber = owner?.options?.id ?? owner?.id
  if (typeof fromFiber === 'string' && fromFiber !== '') return fromFiber
  const loader = ctx.get('loader') as SideLoaderFace | undefined
  const located = loader?.locate?.(ctx.fiber)
  return typeof located === 'string' && located !== '' ? located : undefined
}

/** The Loader row id and package specifier of DSH's /api connection plugin. */
const CONNECTION_ENTRY_ID = 'connection'
const CONNECTION_PLUGIN_NAME = '@deepseek-ai/dsh-client-connection'

/**
 * Declared non-loopback authorities this deployment serves.
 *
 * DSH 0.2.1-rc.1 made `webStartup.trustedHosts` — one entry per `--trusted-host`
 * value — the source its /api fence reads. The 0.2.0 line instead resolved
 * `webRuntime.trustedHosts` (the invocation values plus LAN literals derived
 * from the active bind) into the `connection` row's config, so both are read
 * and merged: the service first, the row as the fallback that keeps 0.2.0
 * deployments working.
 *
 * Only a string array is accepted. A Loader row retains `!!js` expressions
 * unevaluated (`Entry.options.config` is the raw node, not the value the fiber
 * receives), so a non-array must never reach the fence — it would make the
 * authority comparison throw instead of refusing the request.
 */
function trustedHostsOf(ctx: Context): string[] {
  const hosts = new Set<string>()
  const collect = (value: unknown): void => {
    if (!Array.isArray(value)) return
    for (const entry of value) {
      if (typeof entry === 'string' && entry !== '') hosts.add(entry)
    }
  }
  collect((ctx.get('webStartup') as SideWebStartupFace | undefined)?.trustedHosts)
  const loader = ctx.get('loader') as SideLoaderFace | undefined
  for (const entry of loader?.entries?.() ?? []) {
    const options = entry.options
    if (options?.id !== CONNECTION_ENTRY_ID && options?.name !== CONNECTION_PLUGIN_NAME) continue
    collect((options.config as { trustedHosts?: unknown } | undefined)?.trustedHosts)
  }
  return [...hosts]
}

/**
 * The listener's own bind IP literal (DSH 0.2.1-rc.1 fence input). Read from the
 * webserver service so `--host 10.0.0.7` stays reachable even though the literal
 * is deliberately outside `trustedHosts`.
 */
function bindHostOf(ctx: Context): string | undefined {
  const host = ctx.webServer?.host
  return typeof host === 'string' && host !== '' ? host : undefined
}

/**
 * The listener protocol the fence normalizes default Host ports with. Absent
 * before DSH 0.2.1-rc.1 (HTTP-only listeners), where the HTTP default applies.
 */
function listenerProtocolOf(ctx: Context): ApiTrustProtocol {
  return ctx.webServer?.protocol === 'https:' ? 'https:' : DEFAULT_TRUST_PROTOCOL
}

/** Host plugin body: register the /sidechat JSON API routes. */
export function apply(ctx: Context): void {
  const sideChats = new Map<string, SidechatRecord>()
  const parentEventCache = new ParentEventCache(16)
  let settingsFace: SubchatSettingsFace | undefined
  let disposed = false

  // Settings namespaces are Loader entry ids, including user-renamed rows: the
  // id is read off the owning fiber (see `settingsNamespaceOf`).
  ctx.inject(['settings'], (sctx: Context) => {
    const ns = settingsNamespaceOf(ctx)
    if (ns === undefined) return
    sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber))
    const viewOf = (): { value?: unknown; revision?: number } => {
      const descriptor = sctx.settings.describe({ redactSecrets: true }).find((c) => c.ns === ns)
      return descriptor === undefined
        ? { value: undefined, revision: undefined }
        : { value: descriptor.value, revision: descriptor.revision }
    }
    settingsFace = {
      get: viewOf,
      update: async (patch, expectedRevision) => {
        await sctx.settings.update(ns, patch, expectedRevision)
        return viewOf()
      },
    }
    sctx.effect(() => () => { settingsFace = undefined })
  })

  const api = buildApi(ctx, sideChats, () => settingsFace, parentEventCache, () => disposed)

  // Tear every live side chat down with the plugin fiber, and put back the
  // archive of any chat that was mid-turn (a live turn is lifted from the
  // archive for its duration, so an unload would otherwise leave it visible).
  ctx.effect(() => {
    return () => {
      disposed = true
      const records = [...sideChats.values()]
      for (const record of records) {
        record.disposed = true
        record.cancelEpoch += 1
        record.parentSync.generation += 1
        record.syncAbort?.abort()
        record.lookupAbort?.abort()
        record.lookupAbort = undefined
      }
      sideChats.clear()
      parentEventCache.clear()
      void (async () => {
        for (const record of records) {
          try {
            await record.handle.dispose()
          } catch {
            // A half-disposed agent must not stop the archive restore below.
          }
          try {
            await ctx.workspaceRegistry.archiveSession(record.childId)
          } catch {
            // Best-effort: a still-active session stays visible until next run.
          }
        }
      })()
    }
  }, 'dsh-side-chat: dispose side chats')

  // DSH 0.1.6 lists archived sessions in Settings and lets the user restore
  // one. A side chat is archived precisely so it stays out of the session
  // list, so at activation re-archive every recorded side chat that a restore,
  // an interrupted run (turn still open when the harness stopped), or an older
  // run left visible again. Best-effort: records whose session no longer
  // exists are simply skipped.
  ctx.effect(() => {
    void (async () => {
      for (const record of await readRecords()) {
        try {
          await ctx.workspaceRegistry.archiveSession(record.childId)
        } catch {
          // Unknown/expired ids are expected as the record list ages out.
        }
      }
    })()
  }, 'dsh-side-chat: re-archive recorded side chats')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/sidechat/api',
    handler: async (req, res) => {
      if (!isTrustedApiRequest(req, trustedHostsOf(ctx), bindHostOf(ctx), listenerProtocolOf(ctx))) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const method = pathname.startsWith('/sidechat/api/') ? pathname.slice('/sidechat/api/'.length) : undefined
      if (method === undefined || method.includes('/')) {
        writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown sidechat API method' } })
        return
      }
      const handler = (api as Record<string, (payload: unknown) => unknown>)[method]
      if (handler === undefined) {
        writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown sidechat API method "${method}"` } })
        return
      }
      try {
        const payload = await readJsonBody(req)
        writeOk(res, await handler(payload))
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-side-chat: /sidechat/api routes')
}
