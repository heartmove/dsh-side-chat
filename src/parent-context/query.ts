/**
 * Deterministic extraction and retrieval over a parent session event log.
 *
 * The input is the read-only snapshot returned by `sessionQuery.readSession`.
 * No model call, no filesystem access and no mutation happen here: raw events
 * are folded into small sanitized records so excerpts can be searched, viewed
 * and cached without keeping a raw session copy in memory.
 */
import type { SideSessionEvent } from '../context-types.ts'
import { sanitizeAndClip } from './sanitize.ts'

export type ParentEventKind = 'user' | 'assistant' | 'tool' | 'context'

/** One sanitized, clipped event ready for retrieval or display. */
export interface ParentEvent {
  /** Stable event reference (the surface event or tool-call seq). */
  ref: number
  /** Every seq that identifies this event (tool call + result). */
  refs: number[]
  kind: ParentEventKind
  text: string
  truncated: boolean
  /** Tool name for `tool` events. */
  toolName?: string
  isError?: boolean
  /** Context source for `context` events (currently compaction summaries). */
  source?: 'compaction'
  /** Turn/step are kept only for direct relation calculations. */
  turn?: number
  step?: number
}

export const PARENT_CONTEXT_LIMITS = {
  recentDefault: 10,
  recentMax: 30,
  searchDefault: 5,
  searchMax: 15,
  /** Per-event capture ceilings, before mode-specific display clipping. */
  captureChars: {
    user: 2000,
    assistant: 2000,
    toolArgs: 600,
    toolResult: 800,
    context: 1500,
  },
  maxQueryChars: 200,
} as const

const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

const GUIDANCE_MARKER = '[sidechat-guidance]'
const LEGACY_GUIDANCE_PREFIXES = ['[需要时，请读取工作区文件', '[请仅基于上述内容']

/** Internal tool call record used to pair `tool/call` with `tool/result`. */
interface ToolCallRecord {
  seq: number
  callId: string
  name: string
  arguments: string
  turn?: number
  step?: number
}

interface SurfaceStep {
  kind: 'append' | 'replace' | 'remove'
  startSeq?: number
  endSeq?: number
  sourceSeqs?: number[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function eventSeq(event: SideSessionEvent, fallback: number): number {
  return finiteNumber(event.seq) ?? fallback
}

function callIdOfToolResult(data: Record<string, unknown>): string | undefined {
  const message = isRecord(data.message) ? data.message : data
  const source = isRecord(message.source) ? message.source : undefined
  if (typeof source?.callId === 'string' && source.callId !== '') return source.callId
  if (typeof message.toolCallId === 'string' && message.toolCallId !== '') return message.toolCallId
  if (typeof message.callId === 'string' && message.callId !== '') return message.callId
  return undefined
}

function isGuidanceText(text: string): boolean {
  return text.startsWith(GUIDANCE_MARKER) || LEGACY_GUIDANCE_PREFIXES.some((prefix) => text.startsWith(prefix))
}

/**
 * Extract only user-visible text blocks from a content array. Reasoning,
 * images/files (and their base64/paths) and unknown blocks are excluded;
 * images/files become a fixed placeholder so their existence is not lost.
 */
function visibleBlocks(content: unknown): { text: string; omittedMedia: boolean } {
  if (!Array.isArray(content)) return { text: '', omittedMedia: false }
  const texts: string[] = []
  let omittedMedia = false
  for (const raw of content) {
    if (!isRecord(raw)) continue
    if (raw.type === 'text' && typeof raw.text === 'string') {
      if (isGuidanceText(raw.text)) continue
      if (raw.text.trim() !== '') texts.push(raw.text)
    } else if (raw.type === 'image') {
      omittedMedia = true
      texts.push('[image omitted]')
    } else if (raw.type === 'file') {
      omittedMedia = true
      texts.push('[file omitted]')
    }
    // `reasoning`, `tool-call`, `tool-addition`, `tool-removal` and unknown
    // plugin blocks are never surfaced by the parent-context tool.
  }
  return { text: texts.join('\n'), omittedMedia }
}

function captureText(input: string, maxChars: number): { text: string; truncated: boolean } {
  const clipped = sanitizeAndClip(input, maxChars)
  return { text: clipped.text, truncated: clipped.truncated }
}

/**
 * Collect the active surface sequence order after applying append/replace
 * markers. This mirrors the session surface fold for the events this tool
 * reads, so compaction replacements hide shadowed history while a fork's
 * inherited prefix remains visible once.
 */
function foldSurface(events: readonly SideSessionEvent[]): {
  active: Array<{ seq: number; event: SideSessionEvent }>
  shadowedRanges: Array<{ start: number; end: number }>
} {
  const activeSeqs: number[] = []
  const shadowedRanges: Array<{ start: number; end: number }> = []
  const eventBySeq = new Map<number, SideSessionEvent>()

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    if (!SURFACE_EVENT_TYPES.has(event.type)) continue
    const seq = eventSeq(event, index)
    eventBySeq.set(seq, event)
    const rawOp = (event as { surfaceOp?: unknown }).surfaceOp
    const op = foldSurfaceOp(rawOp, event, seq)
    if (op.kind === 'remove') {
      if (op.sourceSeqs !== undefined && op.sourceSeqs.length > 0) {
        const drop = new Set(op.sourceSeqs)
        const kept = activeSeqs.filter((existing) => !drop.has(existing))
        activeSeqs.length = 0
        activeSeqs.push(...kept)
      }
    } else if (op.kind === 'replace') {
      const start = op.startSeq ?? (op.sourceSeqs !== undefined && op.sourceSeqs.length > 0 ? Math.min(...op.sourceSeqs) : undefined)
      const end = op.endSeq ?? (op.sourceSeqs !== undefined && op.sourceSeqs.length > 0 ? Math.max(...op.sourceSeqs) : undefined)
      if (start !== undefined && end !== undefined && start <= end) {
        shadowedRanges.push({ start, end })
      }
      if (op.sourceSeqs !== undefined && op.sourceSeqs.length > 0) {
        const drop = new Set(op.sourceSeqs)
        const kept = activeSeqs.filter((existing) => !drop.has(existing))
        activeSeqs.length = 0
        activeSeqs.push(...kept)
      } else if (start !== undefined && end !== undefined) {
        const kept = activeSeqs.filter((existing) => existing < start || existing > end)
        activeSeqs.length = 0
        activeSeqs.push(...kept)
      }
      activeSeqs.push(seq)
    } else if (op.kind === 'append') {
      activeSeqs.push(seq)
    }
  }

  const active: Array<{ seq: number; event: SideSessionEvent }> = []
  for (const seq of activeSeqs) {
    const event = eventBySeq.get(seq)
    if (event !== undefined) active.push({ seq, event })
  }
  return { active, shadowedRanges }
}

function foldSurfaceOp(rawOp: unknown, event: SideSessionEvent, _seq: number): SurfaceStep {
  if (rawOp === 'remove') {
    const sources = Array.isArray(event.sourceEventSeqs)
      ? event.sourceEventSeqs.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      : []
    return { kind: 'remove', sourceSeqs: sources }
  }
  if (isRecord(rawOp)) {
    if (rawOp.op === 'replace') {
      const startSeq = finiteNumber(rawOp.startSeq)
      const endSeq = finiteNumber(rawOp.endSeq)
      const sources = Array.isArray(rawOp.sourceEventSeqs)
        ? rawOp.sourceEventSeqs.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        : undefined
      return { kind: 'replace', ...(startSeq === undefined ? {} : { startSeq }), ...(endSeq === undefined ? {} : { endSeq }), ...(sources === undefined ? {} : { sourceSeqs: sources }) }
    }
    if (rawOp.op === 'remove') {
      const sources = Array.isArray(rawOp.sourceEventSeqs)
        ? rawOp.sourceEventSeqs.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        : []
      return { kind: 'remove', sourceSeqs: sources }
    }
    return { kind: 'append' }
  }
  if (rawOp === 'replace') {
    const sources = Array.isArray(event.sourceEventSeqs)
      ? event.sourceEventSeqs.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      : undefined
    return { kind: 'replace', ...(sources === undefined ? {} : { sourceSeqs: sources }) }
  }
  // Legacy/migrated rows omitted `surfaceOp` but represented the surface tail.
  return { kind: 'append' }
}

function isShadowed(seq: number, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
  return ranges.some((range) => seq >= range.start && seq <= range.end)
}

/**
 * Fold raw parent session events into sanitized, model-readable events.
 * Real human user messages, assistant text, paired tool calls/results and
 * compaction checkpoints are kept; system prompts, developer messages,
 * plugin/internal injections, reasoning and subagent-produced noise are not.
 */
export function extractParentEvents(events: readonly SideSessionEvent[]): ParentEvent[] {
  const ordered = events
    .map((event, index) => ({ event, seq: eventSeq(event, index), index }))
    .sort((a, b) => a.seq - b.seq || a.index - b.index)
  const orderedEvents = ordered.map((entry) => entry.event)
  const { active, shadowedRanges } = foldSurface(orderedEvents)

  const toolCalls = new Map<string, ToolCallRecord>()
  for (const entry of ordered) {
    if (entry.event.type !== 'tool/call') continue
    const data = isRecord(entry.event.data) ? entry.event.data : {}
    const callId = typeof data.callId === 'string' ? data.callId : undefined
    if (callId === undefined || callId === '') continue
    const turn = finiteNumber(data.turn)
    const step = finiteNumber(data.step)
    toolCalls.set(callId, {
      seq: entry.seq,
      callId,
      name: typeof data.name === 'string' && data.name.trim() !== '' ? data.name.trim() : 'unknown',
      arguments: typeof data.arguments === 'string' ? data.arguments : '',
      ...(turn === undefined ? {} : { turn }),
      ...(step === undefined ? {} : { step }),
    })
  }

  const extracted: ParentEvent[] = []
  const pairedCallIds = new Set<string>()

  for (const { seq, event } of active) {
    const data = isRecord(event.data) ? event.data : {}

    if (event.type === 'user/message') {
      const source = isRecord(data.source) ? data.source : undefined
      const kind = typeof source?.kind === 'string' ? source.kind : undefined
      const isUser = kind === 'user'
      const isCompaction = kind === 'compact-checkpoint'
      if (!isUser && !isCompaction) continue
      const { text: rawText, omittedMedia } = visibleBlocks(data.content)
      if (rawText === '' && !omittedMedia) continue
      const captured = captureText(rawText, isCompaction ? PARENT_CONTEXT_LIMITS.captureChars.context : PARENT_CONTEXT_LIMITS.captureChars.user)
      if (captured.text.trim() === '') continue
      extracted.push({
        ref: seq,
        refs: [seq],
        kind: isCompaction ? 'context' : 'user',
        ...(isCompaction ? { source: 'compaction' as const } : {}),
        text: captured.text,
        truncated: captured.truncated,
      })
      continue
    }

    if (event.type === 'assistant/message') {
      const message = isRecord(data.message) ? data.message : undefined
      const { text: rawText, omittedMedia } = visibleBlocks(message?.content)
      if (rawText === '' && !omittedMedia) continue
      const captured = captureText(rawText, PARENT_CONTEXT_LIMITS.captureChars.assistant)
      if (captured.text.trim() === '') continue
      const turn = finiteNumber(data.turn)
      const step = finiteNumber(data.step)
      extracted.push({
        ref: seq,
        refs: [seq],
        kind: 'assistant',
        text: captured.text,
        truncated: captured.truncated,
        ...(turn === undefined ? {} : { turn }),
        ...(step === undefined ? {} : { step }),
      })
      continue
    }

    if (event.type === 'tool/result') {
      const callId = callIdOfToolResult(data)
      const call = callId === undefined ? undefined : toolCalls.get(callId)
      if (callId !== undefined && call !== undefined) pairedCallIds.add(callId)
      const message = isRecord(data.message) ? data.message : undefined
      const { text: rawResult } = visibleBlocks(message?.content)
      const argsText = call?.arguments ?? ''
      const parts: string[] = []
      let truncated = false
      if (argsText.trim() === '') {
        if (call !== undefined) parts.push('args: unknown')
      } else {
        const argsCaptured = captureText(argsText, PARENT_CONTEXT_LIMITS.captureChars.toolArgs)
        parts.push(`args: ${argsCaptured.text}`)
        truncated = truncated || argsCaptured.truncated
      }
      if (rawResult.trim() === '') {
        parts.push('result: unknown')
      } else {
        const resultCaptured = captureText(rawResult, PARENT_CONTEXT_LIMITS.captureChars.toolResult)
        parts.push(`result: ${resultCaptured.text}`)
        truncated = truncated || resultCaptured.truncated
      }
      const isError = (isRecord(data.message) && data.message.isError === true) || data.error !== undefined
      const turn = finiteNumber(data.turn) ?? call?.turn
      const step = finiteNumber(data.step) ?? call?.step
      const ref = call?.seq ?? seq
      const refs = call === undefined ? [seq] : [call.seq, seq].filter((value, index, list) => list.indexOf(value) === index)
      extracted.push({
        ref,
        refs,
        kind: 'tool',
        toolName: call?.name ?? 'unknown',
        ...(isError ? { isError: true } : {}),
        text: parts.join('\n'),
        truncated,
        ...(turn === undefined ? {} : { turn }),
        ...(step === undefined ? {} : { step }),
      })
    }
  }

  // A still-running tool call (no result yet) is useful context while its turn
  // is live, unless compaction already shadowed it.
  for (const call of toolCalls.values()) {
    if (pairedCallIds.has(call.callId)) continue
    if (isShadowed(call.seq, shadowedRanges)) continue
    const parts: string[] = []
    let truncated = false
    if (call.arguments.trim() === '') {
      parts.push('args: unknown')
    } else {
      const argsCaptured = captureText(call.arguments, PARENT_CONTEXT_LIMITS.captureChars.toolArgs)
      parts.push(`args: ${argsCaptured.text}`)
      truncated = argsCaptured.truncated
    }
    parts.push('result: unknown')
    extracted.push({
      ref: call.seq,
      refs: [call.seq],
      kind: 'tool',
      toolName: call.name,
      text: parts.join('\n'),
      truncated,
      ...(call.turn === undefined ? {} : { turn: call.turn }),
      ...(call.step === undefined ? {} : { step: call.step }),
    })
  }

  return extracted.sort((a, b) => a.ref - b.ref)
}

export interface RecentResult {
  events: ParentEvent[]
  totalVisible: number
  omitted: number
}

/** Latest N visible events in chronological order. */
export function queryRecent(events: readonly ParentEvent[], limitInput?: number): RecentResult {
  const limit = clampLimit(limitInput, PARENT_CONTEXT_LIMITS.recentDefault, PARENT_CONTEXT_LIMITS.recentMax)
  const selected = events.slice(Math.max(0, events.length - limit))
  return { events: selected, totalVisible: events.length, omitted: events.length - selected.length }
}

export interface SearchResult {
  events: ParentEvent[]
  totalVisible: number
  matched: number
  omitted: number
}

function queryTokens(query: string): string[] {
  const normalized = query.trim().toLowerCase().slice(0, PARENT_CONTEXT_LIMITS.maxQueryChars)
  if (normalized === '') return []
  const tokens = normalized.split(/\s+/).filter((token) => token !== '')
  // Add the full phrase as a token when it has spaces, then unique in order.
  const candidates = tokens.length > 1 ? [normalized, ...tokens] : tokens
  return [...new Set(candidates)].slice(0, 12)
}

/** Individual search terms used by both matching and keyword-centered snippets. */
export function searchTerms(query: string): string[] {
  const normalized = query.trim().toLowerCase().slice(0, PARENT_CONTEXT_LIMITS.maxQueryChars)
  if (normalized === '') return []
  return [...new Set(normalized.split(/\s+/).filter((token) => token !== ''))]
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0
  let count = 0
  let from = 0
  while (count < 5) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) break
    count += 1
    from = index + needle.length
  }
  return count
}

/** Deterministic, case-insensitive keyword search; every token must match. */
export function querySearch(events: readonly ParentEvent[], query: string, limitInput?: number): SearchResult {
  const limit = clampLimit(limitInput, PARENT_CONTEXT_LIMITS.searchDefault, PARENT_CONTEXT_LIMITS.searchMax)
  const normalized = query.trim().toLowerCase().slice(0, PARENT_CONTEXT_LIMITS.maxQueryChars)
  const tokens = queryTokens(query)
  if (normalized === '' || tokens.length === 0) {
    return { events: [], totalVisible: events.length, matched: 0, omitted: 0 }
  }
  const terms = searchTerms(query)
  const scored: Array<{ event: ParentEvent; score: number }> = []
  for (const event of events) {
    const haystack = `${event.kind}\n${event.toolName ?? ''}\n${event.text}`.toLowerCase()
    if (!terms.every((term) => haystack.includes(term))) continue
    let score = countOccurrences(haystack, normalized) * 10
    for (const term of terms) score += countOccurrences(haystack, term) * 2
    if (event.kind === 'user' || event.kind === 'assistant') score += 1
    scored.push({ event, score })
  }
  scored.sort((a, b) => b.score - a.score || b.event.ref - a.event.ref)
  const selected = scored.slice(0, limit).map((entry) => entry.event)
  return {
    events: selected,
    totalVisible: events.length,
    matched: scored.length,
    omitted: scored.length - selected.length,
  }
}

export interface DetailResult {
  targetRef: number
  found: boolean
  events: ParentEvent[]
  omitted: number
}

function sameRefSpace(a: ParentEvent, b: ParentEvent): boolean {
  if (a.ref === b.ref) return true
  for (const ref of a.refs) {
    if (b.ref === ref || b.refs.includes(ref)) return true
  }
  return false
}

/** One requested event plus directly related events (tool pairing / step). */
export function queryDetail(events: readonly ParentEvent[], ref: number): DetailResult {
  const target = events.find((event) => event.ref === ref || event.refs.includes(ref))
  if (target === undefined) return { targetRef: ref, found: false, events: [], omitted: 0 }
  const related: ParentEvent[] = []
  for (const event of events) {
    if (event === target) continue
    if (sameRefSpace(target, event)) {
      related.push(event)
      continue
    }
    if (target.turn !== undefined && target.step !== undefined
      && event.turn === target.turn && event.step === target.step
      && ((target.kind === 'assistant' && event.kind === 'tool') || (target.kind === 'tool' && event.kind === 'assistant'))) {
      related.push(event)
    }
  }
  related.sort((a, b) => a.ref - b.ref)
  return { targetRef: target.ref, found: true, events: [target, ...related], omitted: 0 }
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const integer = Math.floor(value)
  if (integer < 1) return fallback
  return Math.min(integer, max)
}

/**
 * IDs of real human user messages claimed by the still-open turn. The host
 * uses this to bind lookup permission to the message that is actually running,
 * so queued follow-ups cannot borrow an earlier turn's switch value.
 */
export function activeTurnUserMessageIds(events: readonly SideSessionEvent[]): string[] {
  const ordered = events
    .map((event, index) => ({ event, seq: eventSeq(event, index), index }))
    .sort((a, b) => a.seq - b.seq || a.index - b.index)
  let openTurnStart = -1
  for (let index = 0; index < ordered.length; index += 1) {
    const type = ordered[index]!.event.type
    if (type === 'turn/start') openTurnStart = index
    else if (type === 'turn/end') openTurnStart = -1
  }
  if (openTurnStart < 0) return []
  const ids: string[] = []
  for (let index = openTurnStart + 1; index < ordered.length; index += 1) {
    const event = ordered[index]!.event
    if (event.type !== 'user/message') continue
    const data = isRecord(event.data) ? event.data : {}
    const source = isRecord(data.source) ? data.source : undefined
    if (source?.kind !== 'user') continue
    if (typeof data.id === 'string' && data.id !== '' && !ids.includes(data.id)) ids.push(data.id)
  }
  return ids
}

function snapshotWatermark(snapshot: unknown, events: readonly SideSessionEvent[]): string {
  const record = isRecord(snapshot) ? snapshot : undefined
  const first = events[0]
  const last = events[events.length - 1]
  const inherited = finiteNumber(record?.inheritedEventCount)
  const firstSeq = first === undefined ? 'none' : String(eventSeq(first, 0))
  const lastSeq = last === undefined ? 'none' : String(eventSeq(last, events.length - 1))
  const lastTime = last !== undefined && typeof last.time === 'number' ? String(last.time) : 'none'
  const lastType = last?.type ?? 'none'
  return `${events.length}:${inherited ?? 'none'}:${firstSeq}:${lastSeq}:${lastTime}:${lastType}`
}

/** Deterministic raw-snapshot metadata used by incremental parent sync. */
export interface ParentSnapshotAnalysis {
  /** Highest raw event seq in the snapshot (-1 for an empty log). */
  throughSeq: number
  /** True when event seqs are non-negative contiguous ascending from 0. */
  sequenceOk: boolean
  /** Missing raw seq ranges; ranges at or below a sync cursor are harmless. */
  gaps: Array<{ start: number; end: number }>
  /** Duplicate raw seqs; only duplicates after a sync cursor are unsafe. */
  duplicateSeqs: number[]
  /** Real human user-message seqs hidden by replace/remove surface operations. */
  shadowedUserSeqs: number[]
  /** Replace/remove rows whose affected range cannot be determined. */
  unknownSurfaceSeqs: number[]
  /** Missing, negative or non-integer seqs make the snapshot unbounded. */
  invalid: boolean
}

/**
 * Analyze raw snapshot continuity and surface replacements without reading body
 * text into the result. Incremental sync only refuses ranges after its cursor:
 * old pruning, compaction of already-scanned history and tool-result replacement
 * therefore do not leave a side chat permanently degraded.
 */
export function analyzeParentSnapshot(events: readonly SideSessionEvent[]): ParentSnapshotAnalysis {
  let invalid = false
  let throughSeq = -1
  const finite: Array<{ seq: number; event: SideSessionEvent; index: number }> = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    const raw = (event as { seq?: unknown }).seq
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      invalid = true
      continue
    }
    finite.push({ seq: raw, event, index })
    if (raw > throughSeq) throughSeq = raw
  }
  finite.sort((a, b) => a.seq - b.seq || a.index - b.index)

  const gaps: Array<{ start: number; end: number }> = []
  const duplicateSeqs: number[] = []
  const userSeqs = new Set<number>()
  let expected = 0
  let previous: number | undefined
  for (const entry of finite) {
    if (previous === entry.seq) {
      duplicateSeqs.push(entry.seq)
    } else {
      if (entry.seq > expected) gaps.push({ start: expected, end: entry.seq - 1 })
      expected = entry.seq + 1
      previous = entry.seq
    }
    if (entry.event.type !== 'user/message') continue
    const data = isRecord(entry.event.data) ? entry.event.data : {}
    const source = isRecord(data.source) ? data.source : undefined
    if (source?.kind === 'user') userSeqs.add(entry.seq)
  }

  const shadowedUserSeqs = new Set<number>()
  const unknownSurfaceSeqs: number[] = []
  for (const { seq, event } of finite) {
    const op = foldSurfaceOp((event as { surfaceOp?: unknown }).surfaceOp, event, seq)
    if (op.kind !== 'remove' && op.kind !== 'replace') continue
    const sources = op.sourceSeqs ?? []
    for (const sourceSeq of sources) {
      if (userSeqs.has(sourceSeq)) shadowedUserSeqs.add(sourceSeq)
    }
    if (op.kind === 'replace') {
      const start = op.startSeq ?? (sources.length > 0 ? Math.min(...sources) : undefined)
      const end = op.endSeq ?? (sources.length > 0 ? Math.max(...sources) : undefined)
      if (start !== undefined && end !== undefined && start <= end) {
        for (const userSeq of userSeqs) {
          if (userSeq >= start && userSeq <= end) shadowedUserSeqs.add(userSeq)
        }
      } else if (sources.length === 0) {
        unknownSurfaceSeqs.push(seq)
      }
    } else if (sources.length === 0) {
      unknownSurfaceSeqs.push(seq)
    }
  }

  return {
    throughSeq,
    sequenceOk: !invalid && gaps.length === 0 && duplicateSeqs.length === 0,
    gaps,
    duplicateSeqs: [...new Set(duplicateSeqs)].sort((a, b) => a - b),
    shadowedUserSeqs: [...shadowedUserSeqs].sort((a, b) => a - b),
    unknownSurfaceSeqs: [...new Set(unknownSurfaceSeqs)].sort((a, b) => a - b),
    invalid,
  }
}

/**
 * Small bounded LRU cache of DERIVED sanitized events, keyed by session id.
 *
 * Cache reuse requires a matching, host-provided non-empty revision token.
 * The watermark is only a secondary sanity check for the same revision; it is
 * not trusted as a freshness token by itself (equal-length/equal-seq edits can
 * collide). When revision is unavailable, the entry is invalidated and the
 * snapshot is re-extracted rather than returning potentially stale content;
 * entries are never stored without a revision.
 *
 * It never stores the raw session snapshot. Both the session count and the
 * total cached event text are bounded; a single oversized session is returned
 * uncached rather than letting one entry exceed the memory budget.
 */
export class ParentEventCache {
  private readonly entries = new Map<string, { watermark: string; events: readonly ParentEvent[]; chars: number; revision: string; analysis: ParentSnapshotAnalysis }>()
  private readonly maxEntries: number
  private readonly maxTotalChars: number
  private totalChars = 0

  constructor(maxEntries = 16, maxTotalChars = 8_000_000) {
    this.maxEntries = Math.max(1, maxEntries)
    this.maxTotalChars = Math.max(1, maxTotalChars)
  }

  get sessionIdCount(): number {
    return this.entries.size
  }

  get totalCharsCached(): number {
    return this.totalChars
  }

  private evictOldest(): void {
    const oldest = this.entries.keys().next().value
    if (oldest === undefined) return
    const entry = this.entries.get(oldest)
    if (entry !== undefined) this.totalChars -= entry.chars
    this.entries.delete(oldest)
  }

  /**
   * Return a cached entry plus raw-snapshot metadata without reading the log.
   * Used by incremental sync so revision hits also retain continuity evidence.
   */
  getCachedSnapshot(sessionId: string, revision: string | undefined): { events: readonly ParentEvent[]; analysis: ParentSnapshotAnalysis } | undefined {
    if (revision === undefined) return undefined
    const hit = this.entries.get(sessionId)
    if (hit === undefined || hit.revision !== revision) return undefined
    this.entries.delete(sessionId)
    this.entries.set(sessionId, hit)
    return { events: hit.events, analysis: hit.analysis }
  }

  /** Return a cached derived entry on an exact revision match. */
  getCached(sessionId: string, revision: string | undefined): readonly ParentEvent[] | undefined {
    return this.getCachedSnapshot(sessionId, revision)?.events
  }

  get(sessionId: string, snapshot: unknown, revision?: string): readonly ParentEvent[] {
    const rawEvents = isRecord(snapshot) && Array.isArray(snapshot.events)
      ? snapshot.events as SideSessionEvent[]
      : []
    const watermark = snapshotWatermark(snapshot, rawEvents)
    const hit = this.entries.get(sessionId)
    if (revision !== undefined && hit !== undefined && hit.revision === revision && hit.watermark === watermark) {
      // Refresh LRU order.
      this.entries.delete(sessionId)
      this.entries.set(sessionId, hit)
      return hit.events
    }
    if (hit !== undefined) {
      this.totalChars -= hit.chars
      this.entries.delete(sessionId)
    }
    const events = extractParentEvents(rawEvents)
    // Without a reliable revision token the fresh extraction is returned but
    // not retained: caching it could later alias stale content to a reused
    // revision, and the old entry was removed above.
    if (revision === undefined) return events
    const chars = events.reduce((sum, event) => sum + event.text.length + (event.toolName?.length ?? 0), 0)
    if (chars > this.maxTotalChars) return events
    while (this.entries.size >= this.maxEntries || (this.entries.size > 0 && this.totalChars + chars > this.maxTotalChars)) {
      this.evictOldest()
    }
    const analysis = analyzeParentSnapshot(rawEvents)
    this.entries.set(sessionId, { watermark, events, chars, revision, analysis })
    this.totalChars += chars
    return events
  }

  clear(): void {
    this.entries.clear()
    this.totalChars = 0
  }
}
