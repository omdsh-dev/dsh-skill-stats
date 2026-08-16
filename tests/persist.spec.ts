import { describe, expect, it } from 'vitest'
import { buildState, parseState, stateToMaps } from '../src/persist.ts'
import { emptySkillStats, recordInvocation } from '../src/store.ts'

describe('persist roundtrip', () => {
  it('builds, parses, and rehydrates a state with table, sessions, and watermarks', () => {
    // Build live maps.
    let stats = emptySkillStats('file-dsh-issue')
    let known = new Set<string>()
    ;({ next: stats, sessions: known } = recordInvocation(stats, 'session-a', 1000, known))
    ;({ next: stats, sessions: known } = recordInvocation(stats, 'session-b', 2000, known))
    const table = new Map([['file-dsh-issue', stats]])
    const sessionSkillCounts = new Map([
      ['session-a', new Map([['file-dsh-issue', { name: 'file-dsh-issue', invocations: 1, firstUsedAt: 1000, lastUsedAt: 1000 }]])],
      ['session-b', new Map([['file-dsh-issue', { name: 'file-dsh-issue', invocations: 1, firstUsedAt: 2000, lastUsedAt: 2000 }]])],
    ])
    const fileWatermarks = new Map([['/log/one.zstd', { size: 123, mtimeMs: 456, contributions: { 'file-dsh-issue': [1000, 2000] } }]])

    const state = buildState(table, sessionSkillCounts, fileWatermarks, 9999)
    expect(state.version).toBe(3)
    expect(state.savedAt).toBe(9999)

    const parsed = parseState(state)
    expect(parsed).not.toBeNull()
    const maps = stateToMaps(parsed!)
    expect(maps.table.get('file-dsh-issue')?.invocations).toBe(2)
    expect(maps.sessionSkillCounts.get('session-a')?.get('file-dsh-issue')?.invocations).toBe(1)
    expect(maps.fileWatermarks.get('/log/one.zstd')).toEqual({ size: 123, mtimeMs: 456, contributions: { 'file-dsh-issue': [1000, 2000] } })
  })

  it('rejects a wrong-version or malformed state', () => {
    expect(parseState(null)).toBeNull()
    expect(parseState({ version: 1, table: {}, sessionSkillCounts: {}, fileWatermarks: {} })).toBeNull() // old version
    expect(parseState({ version: 2, table: {}, sessionSkillCounts: {}, fileWatermarks: {} })).toBeNull() // missing fields
    expect(parseState({ version: 3, table: null, sessionSkillCounts: {}, fileWatermarks: {} })).toBeNull()
  })

  it('rehydrates an empty state to empty maps', () => {
    const state = buildState(new Map(), new Map(), new Map())
    const maps = stateToMaps(parseState(state)!)
    expect(maps.table.size).toBe(0)
    expect(maps.sessionSkillCounts.size).toBe(0)
    expect(maps.fileWatermarks.size).toBe(0)
  })
})
