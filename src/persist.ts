/**
 * Persistence for dsh-skill-stats: serializes the aggregate table, the
 * per-session detail, and the per-file replay watermark to a JSON state file.
 * Pure functions (no I/O) so the shape is testable; I/O lives in the service.
 *
 * @module dsh-skill-stats/persist
 */

import type { SessionSkillStats, SkillStats } from './store.ts'

/**
 * One session log file's replay watermark: skip replay when unchanged.
 * `contributions` records the invocation times this file contributed per
 * skill, so a changed file's old contributions (both count and trend series)
 * can be revoked before it is replayed — preventing cumulative double
 * counting on incremental runs.
 */
export interface FileWatermark {
  /** File size in bytes at last replay. */
  size: number
  /** File mtime (epoch ms) at last replay. */
  mtimeMs: number
  /** skill name → invocation times (epoch ms) contributed by this file. */
  contributions: Record<string, number[]>
}

/** The persisted state file shape. */
export interface StatsState {
  /** Schema version for forward migration. */
  version: 3
  /** When this state was last saved (epoch ms). */
  savedAt: number
  /** skill name → aggregate stats. */
  table: Record<string, SkillStats>
  /** session id → skill name → within-session stats. */
  sessionSkillCounts: Record<string, Record<string, SessionSkillStats>>
  /** absolute log path → replay watermark. */
  fileWatermarks: Record<string, FileWatermark>
}

/** Current schema version. */
export const STATE_VERSION = 3 as const

/** Build the serializable state from live maps. */
export function buildState(
  table: ReadonlyMap<string, SkillStats>,
  sessionSkillCounts: ReadonlyMap<string, ReadonlyMap<string, SessionSkillStats>>,
  fileWatermarks: ReadonlyMap<string, FileWatermark>,
  now: number = Date.now(),
): StatsState {
  return {
    version: STATE_VERSION,
    savedAt: now,
    table: Object.fromEntries(table),
    sessionSkillCounts: Object.fromEntries(
      [...sessionSkillCounts].map(([sid, inner]) => [sid, Object.fromEntries(inner)]),
    ),
    fileWatermarks: Object.fromEntries(fileWatermarks),
  }
}

/** Rehydrate live maps from a parsed state; null when absent or wrong shape. */
export function parseState(raw: unknown): StatsState | null {
  if (raw === null || typeof raw !== 'object') return null
  const state = raw as Partial<StatsState>
  if (state.version !== STATE_VERSION) return null
  if (state.table === null || typeof state.table !== 'object') return null
  if (state.sessionSkillCounts === null || typeof state.sessionSkillCounts !== 'object') return null
  if (state.fileWatermarks === null || typeof state.fileWatermarks !== 'object') return null
  return {
    version: STATE_VERSION,
    savedAt: typeof state.savedAt === 'number' ? state.savedAt : 0,
    table: state.table,
    sessionSkillCounts: state.sessionSkillCounts,
    fileWatermarks: state.fileWatermarks,
  }
}

/** Extract the maps from a parsed state (empty when nothing present). */
export function stateToMaps(state: StatsState): {
  table: Map<string, SkillStats>
  sessionSkillCounts: Map<string, Map<string, SessionSkillStats>>
  fileWatermarks: Map<string, FileWatermark>
} {
  return {
    table: new Map(Object.entries(state.table)),
    sessionSkillCounts: new Map(
      Object.entries(state.sessionSkillCounts).map(([sid, inner]) => [sid, new Map(Object.entries(inner))]),
    ),
    fileWatermarks: new Map(Object.entries(state.fileWatermarks)),
  }
}
