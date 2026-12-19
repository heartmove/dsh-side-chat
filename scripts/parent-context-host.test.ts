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
        header: { cwd: 'C:/work' },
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
      callback()
      return undefined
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

  async function startChat(parentSessionId: string, text: string, lookupEnabled: boolean) {
    const result = await call('sidechat.start', {
      parentSessionId,
      content: [{ type: 'text', text }],
      lookupEnabled,
    })
    expect(result.status).toBe(200)
    return result.body.value.childId as string
  }

  async function followup(childId: string, text: string, lookupEnabled: boolean) {
    const result = await call('sidechat.followup', { childId, content: [{ type: 'text', text }], lookupEnabled })
    expect(result.status).toBe(200)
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
