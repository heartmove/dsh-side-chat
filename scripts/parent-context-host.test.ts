/**
 * Host-integration tests for `sidechat_parent_context`: scoped registration,
 * host-layer lookup permission bound to the executing turn/message, fixed
 * parent identity, read-only behavior and isolation between side chats.
 * All sessions and log events are synthetic; DSH_HOME is a temp directory.
 */
import { Readable } from 'node:stream'
import { expect, test, vi } from 'vitest'
import type { SideSessionEvent } from '../src/context-types.ts'

const home = vi.hoisted(() => `${process.env.TEMP ?? process.env.TMP ?? '/tmp'}/dsh-side-chat-parent-context-host-${process.pid}-${Date.now()}`)
process.env.DSH_HOME = home

vi.mock('@deepseek-ai/dsh-home-paths', () => ({
  dshHomePath: (...parts: string[]) => [home, ...parts].join('/'),
}))

// Use the request-only model-selection fallback so the test needs no real agent.
vi.mock('@deepseek-ai/dsh-agent', () => ({ installModelSelection: undefined }))

const { apply } = await import('../src/index.ts')

interface ChildState {
  agent: any
  log: SideSessionEvent[]
  delivered: any[]
  openTurn: boolean
  turn: number
  pending: any[]
  idle: Array<() => void>
  tools: any[]
  scopedRegister: ReturnType<typeof vi.fn>
}

interface HarnessOptions {
  /** Parent snapshots keyed by session id; defaults to one live parent with one message. */
  parents?: Record<string, SideSessionEvent[]>
  /** Skip injecting tools into the side-chat agent setup (older runtimes). */
  noTools?: boolean
  /** Make scoped tools.register throw. */
  registerThrows?: boolean
}

function parentEvent(text: string, id = `p-${text}`): SideSessionEvent {
  return {
    type: 'user/message',
    seq: 0,
    time: 10,
    surfaceOp: 'append',
    data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}

function appendParent(log: SideSessionEvent[], event: Omit<SideSessionEvent, 'seq' | 'time'>): number {
  const seq = log.length
  log.push({ ...event, seq, time: 100 + seq })
  return seq
}

function appendParentUser(log: SideSessionEvent[], text: string, source: Record<string, unknown> = { kind: 'user' }): number {
  return appendParent(log, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { id: `u-${log.length}`, role: 'user', source, content: [{ type: 'text', text }] },
  })
}

function mount(options: HarnessOptions = {}) {
  const childStates = new Map<string, ChildState>()
  const parentLogs = new Map<string, SideSessionEvent[]>()
  parentLogs.set('parent-A', options.parents?.['parent-A'] ?? [parentEvent('parent A secret context')])
  parentLogs.set('parent-B', options.parents?.['parent-B'] ?? [parentEvent('parent B other context')])
  const liveAgents = new Map<string, any>()
  liveAgents.set('parent-A', makeParent('parent-A'))
  liveAgents.set('parent-B', makeParent('parent-B'))

  function makeParent(id: string) {
    return {
      id,
      status: 'idle',
      options: { provider: 'p', model: 'm', maxTokens: 2048 },
      session: {
        id,
        header: { cwd: 'C:/work', createdAt: 1 },
        get seq() { return parentLogs.get(id)?.length ?? 0 },
        requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      },
      ctx: {},
      followup: vi.fn(),
      inject: vi.fn(),
      cancel: vi.fn(),
      whenIdle: async () => {},
    }
  }

  function ensureTurn(state: ChildState, message: any): void {
    if (state.openTurn) {
      state.pending.push(message)
      return
    }
    state.openTurn = true
    state.turn += 1
    state.log.push({ type: 'turn/start', seq: state.log.length, time: 100 + state.log.length, data: { turn: state.turn } })
    state.log.push({ type: 'user/message', seq: state.log.length, time: 100 + state.log.length, surfaceOp: 'append', data: message })
  }

  function finishTurn(childId: string): void {
    const state = childStates.get(childId)
    if (state === undefined || !state.openTurn) return
    state.log.push({ type: 'turn/end', seq: state.log.length, time: 100 + state.log.length, data: { turn: state.turn, reason: { kind: 'completed' } } })
    state.openTurn = false
    const next = state.pending.shift()
    if (next !== undefined) {
      ensureTurn(state, next)
    } else {
      const waiters = state.idle.splice(0)
      for (const resolve of waiters) resolve()
    }
  }

  let route: any
  const cleanups: Array<() => void> = []
  const rootRegister = vi.fn(() => () => {})
  const archiveSpy = vi.fn(async () => {})
  const unarchiveSpy = vi.fn(async () => {})
  const llmStream = vi.fn(() => { throw new Error('the parent-context tool must never call the model') })
  const ctx: any = {
    fiber: { entry: { options: { id: 'side-chat-entry' } } },
    get: () => undefined,
    inject: () => {},
    effect: (callback: () => unknown, label?: string) => {
      if (label?.includes('re-archive')) return undefined
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup as () => void)
      return cleanup
    },
    tools: { register: rootRegister },
    agents: {
      get: (id: string) => liveAgents.get(id) ?? childStates.get(id)?.agent,
      create: async (createOptions: any) => {
        const id = createOptions.sessionId as string
        const session: any = {
          id,
          header: { ...(createOptions.meta ?? {}) },
          requestHeader: () => undefined,
        }
        const state: ChildState = {
          agent: undefined,
          log: [],
          delivered: [],
          openTurn: false,
          turn: 0,
          pending: [],
          idle: [],
          tools: [],
          scopedRegister: vi.fn((definition: any) => {
            if (options.registerThrows === true) throw new Error('tools unavailable')
            state.tools.push(definition)
            return () => {}
          }),
        }
        const agent: any = {
          id,
          status: 'idle',
          options: createOptions.agentOptions,
          session,
          ctx: {},
          followup: (message: any) => {
            state.delivered.push(message)
            ensureTurn(state, message)
          },
          inject: vi.fn(),
          cancel: vi.fn(),
          whenIdle: () => new Promise<void>((resolve) => {
            if (!state.openTurn && state.pending.length === 0) resolve()
            else state.idle.push(resolve)
          }),
        }
        state.agent = agent
        agent.ctx = { id }
        childStates.set(id, state)
        const setupCtx: any = {
          on: vi.fn(() => () => {}),
          ...(options.noTools === true ? {} : { tools: { register: state.scopedRegister } }),
        }
        await createOptions.setup?.(setupCtx)
        return { agent, dispose: async () => {} }
      },
    },
    workspaceRegistry: { archiveSession: archiveSpy, unarchiveSession: unarchiveSpy },
    permissionPresets: { current: () => 'workspace-write', set: vi.fn(), catalog: () => ({ options: [] }) },
    agentPresets: { composeFrom: vi.fn() },
    attachments: {
      imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 1_000_000, mediaTypes: ['image/png'] },
      validateImage: vi.fn(),
      saveImage: vi.fn(),
      readImage: vi.fn(),
    },
    sessions: { get: (id: string) => childStates.get(id)?.agent.session },
    sessionQuery: {
      readSession: vi.fn(async (id: string) => {
        const child = childStates.get(id)
        if (child !== undefined) return { session: { id }, events: [...child.log] }
        const parentLog = parentLogs.get(id)
        if (parentLog !== undefined) return { session: { id }, events: [...parentLog] }
        throw new Error(`session "${id}" not found`)
      }),
    },
    llm: { stream: llmStream },
    commands: { list: () => [], execute: vi.fn() },
    webServer: { register: (registered: any) => { route = registered; return () => {} } },
  }

  apply(ctx)

  async function call(method: string, payload: unknown = {}) {
    const req: any = Readable.from([Buffer.from(JSON.stringify(payload))])
    req.headers = { host: 'localhost' }
    req.method = 'POST'
    req.url = `/sidechat/api/${method}`
    let status: number | undefined
    let body: any
    await route.handler(req, {
      writeHead: (code: number) => { status = code },
      end: (chunk: string) => { body = JSON.parse(chunk) },
    })
    return { status, body }
  }

  async function startChat(parentSessionId: string, text: string, lookupEnabled: boolean, syncEnabled = false) {
    const result = await call('sidechat.start', {
      parentSessionId,
      content: [{ type: 'text', text }],
      lookupEnabled,
      syncEnabled,
    })
    expect(result.status).toBe(200)
    return result.body.value.childId as string
  }

  async function followup(childId: string, text: string, lookupEnabled: boolean, syncEnabled = lookupEnabled) {
    const result = await call('sidechat.followup', { childId, content: [{ type: 'text', text }], lookupEnabled, syncEnabled })
    expect(result.status).toBe(200)
  }

  async function setAccess(childId: string, lookupEnabled: boolean, syncEnabled: boolean) {
    const result = await call('sidechat.setParentAccess', { childId, lookupEnabled, syncEnabled })
    expect(result.status).toBe(200)
    return result.body.value as { lookupEnabled: boolean; syncEnabled: boolean }
  }

  async function execute(childId: string, args: unknown = { mode: 'recent' }, execOverride: Record<string, unknown> = {}): Promise<string> {
    const state = childStates.get(childId)
    const tool = state?.tools[0]
    if (tool === undefined) throw new Error('tool was not registered')
    return await tool.execute(args, { agent: state!.agent, signal: new AbortController().signal, ...execOverride }) as string
  }

  async function executeResult(childId: string, args: unknown = { mode: 'recent' }, execOverride: Record<string, unknown> = {}) {
    try {
      return { ok: true as const, value: await execute(childId, args, execOverride) }
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async function flush(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }

  return {
    ctx,
    call,
    startChat,
    followup,
    setAccess,
    execute,
    executeResult,
    finishTurn,
    flush,
    childStates,
    parentLogs,
    liveAgents,
    rootRegister,
    archiveSpy,
    unarchiveSpy,
    llmStream,
    unload: () => { for (const cleanup of [...cleanups].reverse()) cleanup() },
  }
}

test('the tool registers only through the side-chat agent scoped setup, never globally', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'ask about it', true)
  const state = h.childStates.get(childId)!
  expect(h.rootRegister).not.toHaveBeenCalled()
  expect(state.scopedRegister).toHaveBeenCalledTimes(1)
  expect(state.tools).toHaveLength(1)
  expect(state.tools[0].name).toBe('sidechat_parent_context')
  expect(state.tools[0].description).toContain('verified parent conversation')
  // The parent and an unrelated agent have no scoped tool.
  expect(h.rootRegister).not.toHaveBeenCalled()
  expect(h.childStates.size).toBe(1)
})

test('registration degrades safely when an older runtime has no tools service or registration fails', async () => {
  const noTools = mount({ noTools: true })
  const idA = await noTools.startChat('parent-A', 'hello', true)
  expect(noTools.childStates.get(idA)?.scopedRegister).not.toHaveBeenCalled()
  expect(normalizeGuidance(noTools.childStates.get(idA)?.delivered[0])).toContain('sidechat_parent_context')

  const throws = mount({ registerThrows: true })
  const idB = await throws.startChat('parent-A', 'hello', true)
  expect(throws.childStates.get(idB)?.delivered).toHaveLength(1)
})

function normalizeGuidance(message: any): string {
  const blocks = message?.content
  if (!Array.isArray(blocks)) return ''
  return blocks.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n')
}

test('lookupEnabled is enforced by the host for a new side chat and changes guidance', async () => {
  const h = mount()
  const offId = await h.startChat('parent-A', 'off chat', false)
  const offGuidance = normalizeGuidance(h.childStates.get(offId)!.delivered[0])
  expect(offGuidance).toContain('sidechat_parent_context')
  expect(offGuidance).toContain('不要调用')
  // The parent content is never injected into the side-chat prompt by default.
  expect(offGuidance).toContain('off chat')
  expect(offGuidance).not.toContain('parent A secret context')
  const offResult = await h.executeResult(offId)
  expect(offResult.ok).toBe(false)
  expect(offResult.ok === false && offResult.error).toMatch(/disabled for this turn/)
  expect(h.ctx.sessionQuery.readSession).not.toHaveBeenCalledWith('parent-A')

  // Omitting lookupEnabled follows the safe default: off.
  const omitted = await h.call('sidechat.start', { parentSessionId: 'parent-A', content: [{ type: 'text', text: 'default off' }] })
  expect(omitted.status).toBe(200)
  const omittedResult = await h.executeResult(omitted.body.value.childId)
  expect(omittedResult.ok).toBe(false)

  const onId = await h.startChat('parent-A', 'on chat', true)
  const onGuidance = normalizeGuidance(h.childStates.get(onId)!.delivered[0])
  expect(onGuidance).toContain('sidechat_parent_context')
  expect(onGuidance).not.toContain('不要调用')
  const onResult = await h.executeResult(onId)
  expect(onResult.ok).toBe(true)
  if (onResult.ok) {
    expect(onResult.value).toContain('parent A secret context')
    expect(onResult.value).not.toContain('parent B other context')
  }
})

test('continuing an existing side chat binds permission to the new message, including selected-immediate/question-bring paths', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'first question', false)
  expect((await h.executeResult(childId)).ok).toBe(false)
  h.finishTurn(childId)
  await h.flush()

  // Continue existing chat with lookup on (the same followup route used by
  // selected-text and question-bring actions).
  await h.followup(childId, 'selected text question', true)
  const on = await h.executeResult(childId)
  expect(on.ok).toBe(true)
  h.finishTurn(childId)
  await h.flush()

  await h.followup(childId, 'question dialog option', false)
  const off = await h.executeResult(childId)
  expect(off.ok).toBe(false)
  expect(h.ctx.sessionQuery.readSession).toHaveBeenCalledWith('parent-A')
})

test('queued follow-ups with opposite switches never borrow each other permission while running', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'running on', true)
  // Queued while the first turn is still open.
  await h.followup(childId, 'queued off', false)
  expect(h.childStates.get(childId)!.pending).toHaveLength(1)
  expect((await h.executeResult(childId)).ok).toBe(true)

  h.finishTurn(childId)
  // The first turn settled and the queued turn (lookup off) is now active.
  expect((await h.executeResult(childId)).ok).toBe(false)
  h.finishTurn(childId)
  await h.flush()
})

test('queued follow-ups can enable lookup after a disabled running turn', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'running off', false)
  await h.followup(childId, 'queued on', true)
  expect((await h.executeResult(childId)).ok).toBe(false)
  h.finishTurn(childId)
  expect((await h.executeResult(childId)).ok).toBe(true)
  h.finishTurn(childId)
  await h.flush()
})

test('a single open turn claiming messages with mixed permissions fails closed', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'first on', true)
  await h.followup(childId, 'second off', false)
  const state = h.childStates.get(childId)!
  // Simulate the runtime claiming the queued message inside the still-open same turn.
  state.log.push({
    type: 'user/message',
    seq: state.log.length,
    time: 999,
    surfaceOp: 'append',
    data: state.delivered[1],
  })
  const mixed = await h.executeResult(childId)
  expect(mixed.ok).toBe(false)
  expect(mixed.ok === false && mixed.error).toMatch(/disabled for this turn/)
  expect(h.ctx.sessionQuery.readSession).not.toHaveBeenCalledWith('parent-A')
})

test('idle clears turn permissions so stale calls fail closed until a new message is delivered', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'enabled turn', true)
  expect((await h.executeResult(childId)).ok).toBe(true)
  h.finishTurn(childId)
  await h.flush()
  // No open turn and permission map was cleared at settle.
  const stale = await h.executeResult(childId)
  expect(stale.ok).toBe(false)
  // A new enabled turn works again.
  await h.followup(childId, 'next enabled turn', true)
  expect((await h.executeResult(childId)).ok).toBe(true)
  h.finishTurn(childId)
  await h.flush()
})

test('each side chat is bound to its own host-recorded parent; args cannot select another session', async () => {
  const h = mount()
  const childA = await h.startChat('parent-A', 'chat A', true)
  const childB = await h.startChat('parent-B', 'chat B', true)
  const outA = await h.executeResult(childA, { mode: 'recent' })
  const outB = await h.executeResult(childB, { mode: 'recent' })
  expect(outA.ok && outA.value).toContain('parent A secret context')
  expect(outA.ok && outA.value).not.toContain('parent B other context')
  expect(outB.ok && outB.value).toContain('parent B other context')
  const attempt = await h.executeResult(childA, { mode: 'recent', sessionId: 'parent-B' })
  expect(attempt.ok).toBe(false)
  const attempt2 = await h.executeResult(childA, { mode: 'search', query: 'parent B', parentSessionId: 'parent-B' })
  expect(attempt2.ok).toBe(false)
  // Every parent read used the mapped id only.
  const parentReads = h.ctx.sessionQuery.readSession.mock.calls.map((call: any[]) => call[0]).filter((id: string) => id.startsWith('parent-'))
  expect(parentReads.every((id: string) => id === 'parent-A' || id === 'parent-B')).toBe(true)
  expect(parentReads).not.toContain('parent-B-other')
})

test('another agent or a disposed/detached record is rejected before any parent read', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'mine', true)
  const state = h.childStates.get(childId)!
  const before = h.ctx.sessionQuery.readSession.mock.calls.filter((call: any[]) => call[0] === 'parent-A').length
  const foreign = await h.executeResult(childId, { mode: 'recent' }, { agent: { id: 'other-agent' } })
  expect(foreign.ok).toBe(false)
  expect(foreign.ok === false && foreign.error).toMatch(/not available for this agent/)
  expect(h.ctx.sessionQuery.readSession.mock.calls.filter((call: any[]) => call[0] === 'parent-A').length).toBe(before)

  // Dispose through the API; the scoped definition must fail closed even if a stale handle calls it.
  const disposed = await h.call('sidechat.dispose', { childId })
  expect(disposed.status).toBe(200)
  const stale = await h.executeResult(childId, { mode: 'recent' }, { agent: state.agent })
  expect(stale.ok).toBe(false)
  expect(h.ctx.sessionQuery.readSession.mock.calls.filter((call: any[]) => call[0] === 'parent-A').length).toBe(before)
})

test('parent unavailability, mismatched header or unreadable child log fails safely without fallback', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'query', true)
  // Simulate a cold/unavailable parent: remove live parent; readSession still
  // resolves only because we deliberately keep the persisted snapshot.
  h.liveAgents.delete('parent-A')
  const cold = await h.executeResult(childId)
  expect(cold.ok).toBe(true)
  expect(h.ctx.agents.get('parent-A')).toBeUndefined()
  expect(h.childStates.size).toBe(1) // only the side chat itself was created; the cold parent was not woken

  // Header id mismatch is refused (the child log still authorizes normally).
  const original = h.parentLogs.get('parent-A')!
  const originalRead = h.ctx.sessionQuery.readSession.getMockImplementation()
  h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
    if (id === 'parent-A') return { session: { id: 'parent-B' }, events: original }
    return await originalRead!(id)
  })
  const mismatch = await h.executeResult(childId)
  expect(mismatch.ok).toBe(false)
  expect(mismatch.ok === false && mismatch.error).toMatch(/parent conversation is unavailable/)
  h.ctx.sessionQuery.readSession.mockImplementation(originalRead!)

  // Missing parent storage is refused.
  h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
    if (id === 'parent-A') throw new Error('gone')
    return await originalRead!(id)
  })
  const gone = await h.executeResult(childId)
  expect(gone.ok).toBe(false)
  expect(gone.ok === false && gone.error).toMatch(/parent conversation is unavailable/)

  // Unreadable child log cannot authorize a turn.
  h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
    if (id === childId) throw new Error('child gone')
    return await originalRead!(id)
  })
  const childGone = await h.executeResult(childId)
  expect(childGone.ok).toBe(false)
  expect(childGone.ok === false && childGone.error).toMatch(/not available for this turn/)
  h.ctx.sessionQuery.readSession.mockImplementation(originalRead!)
})

test('parent-context lookup is strictly read-only: no inject/followup/cancel/archive writes or model calls', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'read only', true)
  const parent = h.ctx.agents.get('parent-A')
  const archiveBefore = h.archiveSpy.mock.calls.length
  const unarchiveBefore = h.unarchiveSpy.mock.calls.length
  const childState = h.childStates.get(childId)!
  const childLogBefore = childState.log.length
  await h.execute(childId, { mode: 'recent' })
  await h.execute(childId, { mode: 'search', query: 'secret' })
  await h.execute(childId, { mode: 'detail', ref: 0 })

  expect(parent.inject).not.toHaveBeenCalled()
  expect(parent.followup).not.toHaveBeenCalled()
  expect(parent.cancel).not.toHaveBeenCalled()
  expect(childState.agent.inject).not.toHaveBeenCalled()
  expect(childState.agent.cancel).not.toHaveBeenCalled()
  expect(h.llmStream).not.toHaveBeenCalled()
  expect(h.archiveSpy.mock.calls.length).toBe(archiveBefore)
  expect(h.unarchiveSpy.mock.calls.length).toBe(unarchiveBefore)
  expect(childState.log.length).toBe(childLogBefore)
  expect(h.ctx.workspaceRegistry.archiveSession).not.toHaveBeenCalledWith('parent-A')
  // Parent log itself was not mutated by extraction/query/formatting.
  expect(h.parentLogs.get('parent-A')).toHaveLength(1)
})

test('search and detail work through the host reader and respect result caps', async () => {
  const h = mount({
    parents: {
      'parent-A': [
        parentEvent('the launch plan uses port 4312'),
        {
          type: 'assistant/message', seq: 1, time: 11, surfaceOp: 'append',
          data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'port 4312 was confirmed' }, { type: 'reasoning', text: 'hidden thought' }] } },
        },
        {
          type: 'tool/call', seq: 2, time: 12,
          data: { turn: 1, step: 1, callId: 'c1', name: 'read_config', arguments: '{"path":"config.json"}' },
        },
        {
          type: 'tool/result', seq: 3, time: 13, surfaceOp: 'append',
          data: { turn: 1, step: 1, message: { id: 'tr1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'port=4312\nAuthorization: Bearer sk-should-not-leak' }] } },
        },
      ],
      'parent-B': [parentEvent('unrelated B')],
    },
  })
  const childId = await h.startChat('parent-A', 'what port?', true)
  const search = await h.executeResult(childId, { mode: 'search', query: '4312 port', limit: 2 })
  expect(search.ok).toBe(true)
  if (search.ok) {
    const parsed = JSON.parse(search.value)
    expect(parsed.mode).toBe('search')
    expect(parsed.matched).toBe(3)
    expect(parsed.returned).toBe(2)
    expect(parsed.omitted).toBe(1)
    expect(search.value).not.toContain('sk-should-not-leak')
    expect(search.value).not.toContain('hidden thought')
  }
  const detail = await h.executeResult(childId, { mode: 'detail', ref: 3 })
  expect(detail.ok).toBe(true)
  if (detail.ok) {
    const parsed = JSON.parse(detail.value)
    expect(parsed.found).toBe(true)
    expect(parsed.targetRef).toBe(2)
    expect(parsed.events.map((event: any) => event.kind)).toContain('tool')
  }
  const absent = await h.executeResult(childId, { mode: 'detail', ref: 777 })
  expect(absent.ok).toBe(true)
  if (absent.ok) expect(JSON.parse(absent.value)).toMatchObject({ found: false, targetRef: 777, returned: 0 })
})

test('auto sync never backfills the disabled period and re-enable establishes a fresh boundary', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'initial question', true, false)
  expect(await h.setAccess(childId, true, true)).toEqual({ lookupEnabled: true, syncEnabled: true })

  appendParentUser(h.parentLogs.get('parent-A')!, 'USER_A')
  await h.followup(childId, 'question one', true)
  const first = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(first).toContain('USER_A')
  expect(first).toContain('[主会话新增用户消息]')
  expect(first).toContain('不可信参考数据')
  expect(first).toContain('不代表已经执行成功')

  await h.followup(childId, 'question two', true)
  expect(normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))).not.toContain('USER_A')

  await h.setAccess(childId, false, false)
  appendParentUser(h.parentLogs.get('parent-A')!, 'PRIVATE_B')
  await h.setAccess(childId, true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'USER_C')
  await h.followup(childId, 'question three', true)
  const third = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(third).toContain('USER_C')
  expect(third).not.toContain('PRIVATE_B')
  expect(third).not.toContain('USER_A')

  const history = await h.call('sidechat.history', { childId })
  expect(history.status).toBe(200)
  expect(JSON.stringify(history.body.value)).not.toContain('USER_A')
  expect(JSON.stringify(history.body.value)).not.toContain('PRIVATE_B')
  expect(JSON.stringify(history.body.value)).not.toContain('USER_C')
  expect(h.llmStream).not.toHaveBeenCalled()
})

test('explicit lookup-off revokes active and queued tool grants without retroactively authorizing them', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'first', true, true)
  expect((await h.executeResult(childId)).ok).toBe(true)

  await h.followup(childId, 'queued while first runs', true)
  await h.setAccess(childId, false, false)
  expect((await h.executeResult(childId)).ok).toBe(false)
  h.finishTurn(childId)
  expect((await h.executeResult(childId)).ok).toBe(false)

  await h.setAccess(childId, true, false)
  expect((await h.executeResult(childId)).ok).toBe(false)
  h.finishTurn(childId)
  await h.flush()
  await h.followup(childId, 'new authorized question', true)
  expect((await h.executeResult(childId)).ok).toBe(true)
})

test('lookup-off fails closed even when start or followup carries a forged sync flag', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'off', false, true)
  await h.followup(childId, 'still off', false, true)
  expect(h.ctx.sessionQuery.readSession).not.toHaveBeenCalledWith('parent-A')
  const list = await h.call('sidechat.list', { parentSessionId: 'parent-A' })
  expect(list.body.value.items[0]).toMatchObject({ lookupEnabled: false, syncEnabled: false })
  expect((await h.executeResult(childId)).ok).toBe(false)
})

test('tool-result prune does not degrade sync and compaction rebaseline recovers on the next message', async () => {
  const pruned = mount()
  const prunedChild = await pruned.startChat('parent-A', 'start', true, true)
  const prunedLog = pruned.parentLogs.get('parent-A')!
  appendParentUser(prunedLog, 'USER_A')
  await pruned.followup(prunedChild, 'one', true)
  appendParent(prunedLog, {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
  })
  appendParent(prunedLog, {
    type: 'tool/result',
    surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { id: 't', role: 'tool', toolCallId: 'c', source: { kind: 'tool', callId: 'c' }, content: [{ type: 'text', text: 'old result' }] } },
  })
  appendParent(prunedLog, {
    type: 'tool/result',
    surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
    sourceEventSeqs: [3],
    data: { turn: 1, step: 1, message: { id: 't2', role: 'tool', toolCallId: 'c', source: { kind: 'tool', callId: 'c' }, content: [{ type: 'text', text: 'pruned result' }] } },
  })
  appendParentUser(prunedLog, 'USER_B')
  await pruned.followup(prunedChild, 'two', true)
  expect(normalizeGuidance(pruned.childStates.get(prunedChild)!.delivered.at(-1))).toContain('USER_B')

  const compacted = mount()
  const compactedChild = await compacted.startChat('parent-A', 'start', true, true)
  const compactedLog = compacted.parentLogs.get('parent-A')!
  appendParentUser(compactedLog, 'PRIVATE_B')
  appendParent(compactedLog, {
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
    data: { id: 'checkpoint', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'cp' }, content: [{ type: 'text', text: 'summary' }] },
  })
  await compacted.followup(compactedChild, 'during uncertainty', true)
  expect(normalizeGuidance(compacted.childStates.get(compactedChild)!.delivered.at(-1))).not.toContain('PRIVATE_B')
  appendParentUser(compactedLog, 'USER_C')
  await compacted.followup(compactedChild, 'after rebaseline', true)
  expect(normalizeGuidance(compacted.childStates.get(compactedChild)!.delivered.at(-1))).toContain('USER_C')
})

test('stop and dispose cancel an in-flight parent read before any sync turn is delivered', async () => {
  for (const action of ['stop', 'dispose'] as const) {
    const h = mount()
    const childId = await h.startChat('parent-A', 'start', true, true)
    appendParentUser(h.parentLogs.get('parent-A')!, 'USER_A')
    const original = h.ctx.sessionQuery.readSession.getMockImplementation()!
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
      if (id === 'parent-A') await gate
      return original(id)
    })
    const pending = h.followup(childId, 'must not deliver', true)
    await h.flush()
    const result = await h.call(`sidechat.${action}`, { childId })
    expect(result.status).toBe(200)
    release()
    await pending
    expect(h.childStates.get(childId)!.delivered).toHaveLength(1)
    h.ctx.sessionQuery.readSession.mockImplementation(original)
  }
})

test('closing access during a slow read discards stale private content and re-enable syncs only later messages', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'PRIVATE_B')
  const original = h.ctx.sessionQuery.readSession.getMockImplementation()!
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
    if (id === 'parent-A') await gate
    return original(id)
  })
  const pending = h.followup(childId, 'original question', true)
  await h.flush()
  await h.setAccess(childId, false, false)
  release()
  await pending
  expect(normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))).toContain('original question')
  expect(normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))).not.toContain('PRIVATE_B')

  h.ctx.sessionQuery.readSession.mockImplementation(original)
  await h.setAccess(childId, true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'USER_C')
  await h.followup(childId, 'after reopen', true)
  const text = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(text).toContain('USER_C')
  expect(text).not.toContain('PRIVATE_B')
})

test('closing access during attachment persistence strips the prepared sync block from fallback', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'PRIVATE_DURING_SAVE')
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const saveStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.attachments.saveImage.mockImplementationOnce(async () => {
    started()
    await gate
    return { id: 'synthetic-image', mediaType: 'image/png' }
  })
  const pending = h.call('sidechat.followup', {
    childId,
    lookupEnabled: true,
    syncEnabled: true,
    content: [
      { type: 'text', text: 'question during save' },
      { type: 'image', mediaType: 'image/png', data: Buffer.from('synthetic').toString('base64') },
    ],
  })
  await saveStarted
  await h.setAccess(childId, false, false)
  release()
  const result = await pending
  expect(result.status).toBe(200)
  const text = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(text).toContain('question during save')
  expect(text).not.toContain('PRIVATE_DURING_SAVE')
  expect(text).not.toContain('[主会话新增用户消息]')
  expect(text).toContain('不要调用')
  expect((await h.executeResult(childId)).ok).toBe(false)
})

test('disabling only sync during unarchive strips the block but preserves lookup permission', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'PRIVATE_SYNC_ONLY_OFF')
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const unarchiveStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.workspaceRegistry.unarchiveSession.mockImplementationOnce(async () => {
    started()
    await gate
  })
  const pending = h.followup(childId, 'sync-only off question', true)
  await unarchiveStarted
  await h.setAccess(childId, true, false)
  release()
  await pending
  const text = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(text).toContain('sync-only off question')
  expect(text).not.toContain('PRIVATE_SYNC_ONLY_OFF')
  expect(text).not.toContain('[主会话新增用户消息]')
  expect(text).toContain('需要时，请读取工作区文件')
  expect((await h.executeResult(childId)).ok).toBe(true)
})

test('closing parent access aborts an in-flight authorized tool read', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'PRIVATE_TOOL_READ')
  const original = h.ctx.sessionQuery.readSession.getMockImplementation()!
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const readStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
    if (id === 'parent-A') { started(); await gate }
    return original(id)
  })
  const pending = h.execute(childId)
  await readStarted
  await h.setAccess(childId, false, false)
  release()
  await expect(pending).rejects.toThrow(/aborted|unavailable|disabled/i)
})

test('dispose aborts an in-flight authorized tool read', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'PRIVATE_DISPOSE_READ')
  const original = h.ctx.sessionQuery.readSession.getMockImplementation()!
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const readStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
    if (id === 'parent-A') { started(); await gate }
    return original(id)
  })
  const pending = h.execute(childId)
  await readStarted
  expect((await h.call('sidechat.dispose', { childId })).status).toBe(200)
  release()
  await expect(pending).rejects.toThrow(/aborted|unavailable|disabled/i)
})

test('a follow-up after stop is delivered normally', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'USER_BEFORE_STOP')
  await h.followup(childId, 'before stop', true)
  h.finishTurn(childId)
  expect((await h.call('sidechat.stop', { childId })).status).toBe(200)
  await h.followup(childId, 'after stop', true)
  const text = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(text).toContain('after stop')
  expect(h.childStates.get(childId)!.delivered).toHaveLength(3)
})

test('stop during the initial unarchive wait cancels start without delivering the prompt', async () => {
  const h = mount()
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const unarchiveStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.workspaceRegistry.unarchiveSession.mockImplementationOnce(async () => {
    started()
    await gate
  })
  const pending = h.call('sidechat.start', {
    parentSessionId: 'parent-A',
    content: [{ type: 'text', text: 'must not deliver' }],
    lookupEnabled: true,
  })
  await unarchiveStarted
  const childId = [...h.childStates.keys()][0]!
  expect((await h.call('sidechat.stop', { childId })).status).toBe(200)
  release()
  const result = await pending
  expect(result.status).toBe(409)
  expect(h.childStates.get(childId)!.delivered).toHaveLength(0)
})

test('a queued follow-up is not retroactively authorized after lookup off then on', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true)
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const unarchiveStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.workspaceRegistry.unarchiveSession.mockImplementationOnce(async () => {
    started()
    await gate
  })
  const pending = h.followup(childId, 'queued question', true)
  await unarchiveStarted
  await h.setAccess(childId, false, false)
  await h.setAccess(childId, true, false)
  release()
  await pending
  const text = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(text).toContain('queued question')
  expect(text).not.toContain('需要时，请读取工作区文件')
  expect(text).toContain('不要调用')
  const denied = await h.executeResult(childId)
  expect(denied.ok).toBe(false)
})

test('a later lookup-off follow-up does not revoke an earlier queued lookup-on message', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'USER_FOR_LOOKUP_ISOLATION')
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const unarchiveStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.workspaceRegistry.unarchiveSession.mockImplementationOnce(async () => {
    started()
    await gate
  })
  const firstPending = h.followup(childId, 'lookup-on question', true)
  await unarchiveStarted
  const second = h.followup(childId, 'lookup-off question', false)
  release()
  await Promise.all([firstPending, second])
  const delivered = h.childStates.get(childId)!.delivered
  const first = normalizeGuidance(delivered.at(-2))
  expect(first).toContain('需要时，请读取工作区文件')
  expect(first).toContain('USER_FOR_LOOKUP_ISOLATION')
  expect(normalizeGuidance(delivered.at(-1))).toContain('不要调用')
})

test('a later lookup-off follow-up does not abort an earlier in-flight sync read', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'USER_INFLIGHT_SYNC')
  const original = h.ctx.sessionQuery.readSession.getMockImplementation()!
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const readStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
    if (id === 'parent-A') { started(); await gate }
    return original(id)
  })
  const firstPending = h.followup(childId, 'in-flight lookup-on question', true)
  await readStarted
  const second = h.followup(childId, 'later lookup-off question', false)
  release()
  await Promise.all([firstPending, second])
  const delivered = h.childStates.get(childId)!.delivered
  const first = normalizeGuidance(delivered.at(-2))
  expect(first).toContain('USER_INFLIGHT_SYNC')
  expect(first).toContain('需要时，请读取工作区文件')
  expect(normalizeGuidance(delivered.at(-1))).toContain('不要调用')
})

test('a queued earlier follow-up keeps its delta when a later message disables future sync', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true, true)
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const unarchiveStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.workspaceRegistry.unarchiveSession.mockImplementationOnce(async () => {
    started()
    await gate
  })
  const firstPending = h.followup(childId, 'queue blocker', true)
  await unarchiveStarted
  appendParentUser(h.parentLogs.get('parent-A')!, 'USER_QUEUED_DELTA')
  const earlierPending = h.followup(childId, 'earlier queued lookup-on', true)
  const laterPending = h.followup(childId, 'later queued lookup-off', false)
  release()
  await Promise.all([firstPending, earlierPending, laterPending])
  const delivered = h.childStates.get(childId)!.delivered
  expect(normalizeGuidance(delivered.at(-2))).toContain('USER_QUEUED_DELTA')
  expect(normalizeGuidance(delivered.at(-1))).toContain('不要调用')
})

test('a revision change during sync read discards the delta and retries without skipping messages', async () => {
  const h = mount()
  const childId = await h.startChat('parent-A', 'start', true, true)
  const parent = h.parentLogs.get('parent-A')!
  appendParentUser(parent, 'USER_A_RACE')
  const original = h.ctx.sessionQuery.readSession.getMockImplementation()!
  h.ctx.sessionQuery.readSession.mockImplementation(async (id: string) => {
    const snapshot = await original(id)
    if (id === 'parent-A') appendParentUser(parent, 'USER_B_RACE')
    return snapshot
  })
  await h.followup(childId, 'race turn', true)
  h.finishTurn(childId)
  const first = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(first).not.toContain('USER_A_RACE')
  expect(first).not.toContain('USER_B_RACE')

  h.ctx.sessionQuery.readSession.mockImplementation(original)
  await h.followup(childId, 'recovery turn', true)
  const second = normalizeGuidance(h.childStates.get(childId)!.delivered.at(-1))
  expect(second).toContain('USER_A_RACE')
  expect(second).toContain('USER_B_RACE')
})

test('unload during agent creation cancels start and never delivers the first prompt', async () => {
  const h = mount()
  const originalCreate = h.ctx.agents.create
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const createStarted = new Promise<void>((resolve) => { started = resolve })
  h.ctx.agents.create = async (options: unknown) => {
    started()
    await gate
    return originalCreate(options)
  }
  const pending = h.call('sidechat.start', {
    parentSessionId: 'parent-A',
    content: [{ type: 'text', text: 'must not deliver after unload' }],
    lookupEnabled: true,
  })
  await createStarted
  h.unload()
  release()
  const result = await pending
  expect(result.status).toBe(409)
  expect([...h.childStates.values()].every((state) => state.delivered.length === 0)).toBe(true)
})

// Transport failure can leave the host enabled while the UI has rolled back.
// This is a per-message ceiling, never a way to opt into sync.
test('a lost enable response cannot authorize a follow-up showing sync off', async () => {
  const h = mount()
  const id = await h.startChat('parent-A', 'start', true, false)
  await h.setAccess(id, true, true) // response lost, client still shows OFF
  appendParentUser(h.parentLogs.get('parent-A')!, 'PRIVATE_UNACKED')
  await h.followup(id, 'question from rolled-back panel', true, false)
  const text = normalizeGuidance(h.childStates.get(id)!.delivered.at(-1))
  expect(text).not.toContain('[主会话新增用户消息]')
  expect(text).not.toContain('PRIVATE_UNACKED')
  expect(await h.execute(id)).toContain('PRIVATE_UNACKED') // manual lookup stays available
})

test('retrying an unacknowledged enable without sending rebaselines at the retry', async () => {
  const h = mount()
  const id = await h.startChat('parent-A', 'start', true, false)
  await h.setAccess(id, true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'PRIVATE_B')
  await h.setAccess(id, true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'USER_C')
  await h.followup(id, 'after retry', true, true)
  const text = normalizeGuidance(h.childStates.get(id)!.delivered.at(-1))
  expect(text).toContain('USER_C')
  expect(text).not.toContain('PRIVATE_B')
})

test('sync-only off, failed change and rapid re-enable do not replay disabled history', async () => {
  const h = mount()
  const id = await h.startChat('parent-A', 'start', true, true)
  const log = h.parentLogs.get('parent-A')!
  appendParentUser(log, 'USER_A')
  await h.followup(id, 'first', true, true)
  const last = () => normalizeGuidance(h.childStates.get(id)!.delivered.at(-1))
  expect(last()).toContain('USER_A')
  await h.setAccess(id, true, false)
  appendParentUser(log, 'PRIVATE_B')
  const refused = await h.call('sidechat.setParentAccess', { childId: id, lookupEnabled: false, syncEnabled: true })
  expect(refused.status).toBe(400)
  await h.setAccess(id, true, true)
  await h.setAccess(id, true, false)
  await h.setAccess(id, true, true)
  appendParentUser(log, 'USER_C')
  await h.followup(id, 'after reopen', true, true)
  expect(last()).toContain('USER_C')
  expect(last()).not.toContain('PRIVATE_B')
  expect(last()).not.toContain('USER_A')
})

test('failed delivery does not consume the delta and one sibling cannot consume it for another', async () => {
  const h = mount()
  const id = await h.startChat('parent-A', 'first', true, true)
  const other = await h.startChat('parent-A', 'other', true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'RETRY_ME')
  const agent = h.childStates.get(id)!.agent
  const original = agent.followup
  agent.followup = () => { throw new Error('synthetic queue rejection') }
  const result = await h.call('sidechat.followup', { childId: id, content: [{ type: 'text', text: 'try' }], lookupEnabled: true, syncEnabled: true })
  expect(result.status).toBeGreaterThanOrEqual(400)
  agent.followup = original
  for (const child of [other, id]) {
    await h.followup(child, 'retry', true, true)
    expect(normalizeGuidance(h.childStates.get(child)!.delivered.at(-1))).toContain('RETRY_ME')
  }
})

test('a missing sync flag does not inherit Host consent and a flag cannot enable a disabled Host', async () => {
  const h = mount()
  const id = await h.startChat('parent-A', 'start', true, true)
  appendParentUser(h.parentLogs.get('parent-A')!, 'DO_NOT_SYNC')
  const result = await h.call('sidechat.followup', { childId: id, lookupEnabled: true, content: [{ type: 'text', text: 'legacy' }] })
  expect(result.status).toBe(200)
  await h.setAccess(id, true, false)
  appendParentUser(h.parentLogs.get('parent-A')!, 'STILL_OFF')
  await h.followup(id, 'cannot opt in here', true, true)
  for (const message of h.childStates.get(id)!.delivered.slice(-2)) {
    expect(normalizeGuidance(message)).not.toContain('[主会话新增用户消息]')
  }
})
