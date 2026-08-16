/**
 * dsh-skill-stats — plugin entry.
 *
 * The plugin is `SkillStatsService` itself (token-meter / compact-basic
 * pattern): mounting the default export registers the service, subscribes to
 * live session/event frames, replays existing session logs, and serves the
 * stats API. See `stats.ts` for the implementation.
 *
 * @module dsh-skill-stats
 */

export { default, SkillStatsService, scanSessionLogs, SESSIONS_DIR } from './stats.ts'
export type { SessionSkillSnapshot, SessionSkillStats, SkillStats, SkillStatsSnapshot } from './store.ts'
