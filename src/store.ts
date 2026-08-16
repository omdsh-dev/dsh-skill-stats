/**
 * Skill usage statistics state: one row per skill, aggregated across
 * sessions. Immutable snapshot reads; mutations go through the service.
 *
 * @module dsh-skill-stats/store
 */

/** One skill's aggregated usage statistics. */
export interface SkillStats {
  /** Skill name (as referenced by the `skill` tool's `name` argument). */
  name: string
  /** Total number of `skill` tool invocations across all replayed sessions. */
  invocations: number
  /** Number of distinct sessions that invoked this skill. */
  sessions: number
  /** Unix epoch ms of the first observed invocation (undefined when never invoked). */
  firstUsedAt?: number
  /** Unix epoch ms of the most recent invocation (undefined when never invoked). */
  lastUsedAt?: number
  /** Every observed invocation time (epoch ms), ascending. Trend plots read this. */
  callTimes?: number[]
}

/** Snapshot of the full statistics table. */
export type SkillStatsSnapshot = ReadonlyMap<string, SkillStats>

/** One skill's usage within one session. */
export interface SessionSkillStats {
  /** Skill name. */
  name: string
  /** Invocations within this session. */
  invocations: number
  /** First invocation time in this session (undefined when unknown). */
  firstUsedAt?: number
  /** Most recent invocation time in this session (undefined when unknown). */
  lastUsedAt?: number
  /** Every invocation time within this session (epoch ms, ascending). */
  callTimes?: number[]
}

/** Per-session usage table: skill name → within-session stats. */
export type SessionSkillSnapshot = ReadonlyMap<string, SessionSkillStats>

/** Create an empty row for one skill name. */
export function emptySkillStats(name: string): SkillStats {
  return { name, invocations: 0, sessions: 0 }
}

/** Increment a per-session skill counter, carrying the observed time. */
export function recordSessionSkill(
  current: SessionSkillStats | undefined,
  name: string,
  time: number,
): SessionSkillStats {
  const next: SessionSkillStats = {
    name,
    invocations: (current?.invocations ?? 0) + 1,
  }
  if (time > 0) {
    next.firstUsedAt = current?.firstUsedAt ?? time
    next.lastUsedAt = Math.max(current?.lastUsedAt ?? 0, time)
    next.callTimes = [...(current?.callTimes ?? []), time]
  }
  return next
}

/**
 * Record one invocation of a skill in a session.
 * @param stats - the current row (may be the shared empty row — never mutated).
 * @param sessionId - the session that invoked the skill.
 * @param time - invocation event time (epoch ms).
 * @param knownSessions - session ids already counted for this skill (mutation helper).
 * @returns the new row and the updated known-session set.
 */
export function recordInvocation(
  stats: SkillStats,
  sessionId: string,
  time: number,
  knownSessions: ReadonlySet<string>,
): { next: SkillStats; sessions: Set<string> } {
  const sessions = new Set(knownSessions)
  sessions.add(sessionId)
  // `time` may be 0 when unknown (some old logs omit it); never let an
  // unknown time overwrite a known one or claim a bogus "first use".
  const firstUsedAt = stats.firstUsedAt ?? (time > 0 ? time : undefined)
  const lastUsedAt = time > 0
    ? Math.max(stats.lastUsedAt ?? 0, time)
    : stats.lastUsedAt
  // Append the observed time to the trend series (ascending by replay order;
  // live events arrive in time order too). Unknown (0) times are skipped.
  const callTimes = time > 0
    ? [...(stats.callTimes ?? []), time]
    : stats.callTimes
  return {
    next: {
      name: stats.name,
      invocations: stats.invocations + 1,
      sessions: sessions.size,
      ...(firstUsedAt === undefined ? {} : { firstUsedAt }),
      ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
      ...(callTimes === undefined ? {} : { callTimes }),
    },
    sessions,
  }
}

/** Zombie detection helpers. */

/** A skill is a zombie when it has not been invoked within `windowMs`. */
export function isZombie(stats: SkillStats, now: number, windowMs: number): boolean {
  if (stats.invocations === 0) return true // never used
  if (stats.lastUsedAt === undefined) return true
  return now - stats.lastUsedAt > windowMs
}

/** Common zombie windows (ms). */
export const ZOMBIE_WINDOWS = {
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000,
} as const
