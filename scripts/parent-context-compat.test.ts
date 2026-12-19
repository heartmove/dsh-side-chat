/**
 * Compatibility checks against the real installed DSH packages:
 * - real V3→V4 migrated session fixture and a strict-validation V4 restore;
 * - the real `@deepseek-ai/dsh-tools` JSON Schema subset validator (loaded from
 *   the installed transitive package if present) for the tool's schemas.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { createParentContextTool, extractParentEvents } from '../src/parent-context/index.ts'
import { migratedSession } from './v4-fixture.mjs'

function findDshToolsRoot(): string | undefined {
  try {
    const pnpm = join(process.cwd(), 'node_modules', '.pnpm')
    const directory = readdirSync(pnpm).find((name) => name.startsWith('@deepseek-ai+dsh-tools@'))
    return directory === undefined ? undefined : join(pnpm, directory, 'node_modules', '@deepseek-ai', 'dsh-tools')
  } catch {
    return undefined
  }
}

const dshToolsRoot = findDshToolsRoot()
const dshToolsSchema: any = dshToolsRoot === undefined
  ? undefined
  : await import(pathToFileURL(join(dshToolsRoot, 'lib', 'types', 'json-schema.js')).href)

test('a real migrated V3/V4 session fixture yields only its human message and guidance stays hidden', () => {
  const snapshot = migratedSession()
  const extracted = extractParentEvents(snapshot.events as any)
  expect(extracted).toEqual([{ ref: 5, refs: [5], kind: 'user', text: 'continue', truncated: false }])
})

test('a strict-validation V4 restore with user, assistant text, reasoning and a turn boundary extracts cleanly', () => {
  const restore = sessionFormatCatalog.createRestore(
    { type: 'session', version: 4, id: 'real-v4', createdAt: 1, isSeeded: false, delegationDepth: 0 },
    { recovery: 'strict', validation: 'current' },
  )
  const rows = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'v4 question' }] }, surfaceOp: 'append' },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'v4 answer' }, { type: 'reasoning', text: 'hidden reasoning' }],
        },
      },
      surfaceOp: 'append',
    },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  rows.forEach((row, seq) => restore.decodeRow({ ...row, seq, time: seq + 2 }))
  const snapshot = restore.finish()
  const extracted = extractParentEvents(snapshot.events as any)
  expect(extracted.map((event) => [event.kind, event.text])).toEqual([
    ['user', 'v4 question'],
    ['assistant', 'v4 answer'],
  ])
  expect(JSON.stringify(extracted)).not.toContain('hidden reasoning')
})

test.skipIf(dshToolsSchema === undefined)('the tool schema is accepted by the installed DSH JSON Schema subset and rejects unknown session arguments', async () => {
  const tool = createParentContextTool({
    authorize: async () => 'parent',
    readParent: async () => ({ events: [] }),
  })
  expect(() => dshToolsSchema.assertSupportedJsonSchema(tool.parameters)).not.toThrow()
  expect(() => dshToolsSchema.assertSupportedJsonSchema(tool.output.schema)).not.toThrow()
  expect(dshToolsSchema.validateJsonSchemaValue(tool.parameters, { mode: 'search', query: 'port', limit: 5 }, '')).toEqual([])
  expect(dshToolsSchema.validateJsonSchemaValue(tool.parameters, { mode: 'detail', ref: 3 }, '')).toEqual([])
  expect(dshToolsSchema.validateJsonSchemaValue(tool.parameters, { sessionId: 'other' }, '').length).toBeGreaterThan(0)
  expect(dshToolsSchema.validateJsonSchemaValue(tool.parameters, { mode: 'search', query: 1 }, '').length).toBeGreaterThan(0)
  expect(dshToolsSchema.validateJsonSchemaValue(tool.output.schema, 'result text', '')).toEqual([])
})

test.skipIf(dshToolsSchema === undefined)('real DSH schema validation agrees with our argument parser on valid and invalid shapes', () => {
  const tool = createParentContextTool({ authorize: async () => 'parent', readParent: async () => ({ events: [] }) })
  const validCandidates = [
    { mode: 'recent', limit: 10 },
    { mode: 'search', query: 'alpha beta', limit: 5 },
    { mode: 'detail', ref: 12 },
    {},
  ]
  for (const candidate of validCandidates) {
    expect(dshToolsSchema.validateJsonSchemaValue(tool.parameters, candidate, '')).toEqual([])
  }
  for (const candidate of [{ mode: 'recent', limit: 1.5 }, { mode: 'search', query: 1 }, { sessionId: 'x' }]) {
    expect(dshToolsSchema.validateJsonSchemaValue(tool.parameters, candidate, '').length).toBeGreaterThan(0)
  }
})
