/**
 * dsh-skill-stats — the plugin is the service (token-meter / compact-basic
 * pattern). Mounting `SkillStatsService` via `ctx.plugin` registers the
 * `skillStats` service, subscribes to live `session/event` frames, replays
 * existing session logs at startup (historical skill invocations), and
 * optionally serves a stats API over `webServer`.
 *
 * All reading is read-only — this plugin never writes session logs or skill
 * files.
 *
 * @module dsh-skill-stats
 */

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from 'cordis'
import { Service } from 'cordis'
import z from 'schemastery'
import { zstdDecompress } from 'node:zlib'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { emptySkillStats, recordInvocation, recordSessionSkill, type SessionSkillSnapshot, type SessionSkillStats, type SkillStats, type SkillStatsSnapshot } from './store.ts'
import { buildState, parseState, stateToMaps, type FileWatermark } from './persist.ts'

/** Directory layout under DSH_HOME. */
const SESSIONS_DIR = 'sessions'
/** Plugin data directory under DSH_HOME. */
const PLUGIN_DIR = join('plugins', 'dsh-skill-stats')
/** Persisted stats file name. */
const STATS_FILE = 'stats.json'
/** Session log filename (uncompressed and zstd variants). */
const LOG_NAMES = ['session.jsonl', 'session.jsonl.zstd'] as const
/** Zstandard frame magic (little-endian 0xFD2FB528). */
const ZSTD_MAGIC = 0xFD2FB528
/** Event emitted once the startup replay (including any incremental pass) settles. */
const REPLAY_DONE_EVENT = 'skill-stats/replay-done'

declare module 'cordis' {
  interface Context {
    skillStats: SkillStatsService
  }

  interface Events {
    /** Emitted once the startup replay (including any incremental pass) settles. */
    'skill-stats/replay-done'(_: { replayed: number }): void
  }
}

/** Plugin configuration. */
export interface Config {
  /** Disable persistence (tests, ephemeral surfaces). Default false. */
  persist?: boolean
}

/** Runtime configuration schema. */
export const Config: z<Config> = z.object({
  persist: z.boolean().default(true),
})

/** One parsed `tool/call` event, shape-checked (the durable log crosses JSON). */
interface ToolCallRecord {
  name?: unknown
  arguments?: unknown
  turn?: unknown
  step?: unknown
  /** Event time (Unix epoch ms), from the log line's top-level `time`. */
  time?: number
}

/** Parse one session-log line into a tool/call event, or undefined. */
function parseToolCall(line: string): ToolCallRecord | undefined {
  try {
    const event = JSON.parse(line) as { type?: unknown; data?: unknown; time?: unknown }
    if (event.type !== 'tool/call') return undefined
    const data = event.data as ToolCallRecord | undefined
    if (typeof data?.name !== 'string') return undefined
    const time = typeof event.time === 'number' ? event.time : undefined
    return time === undefined
      ? { ...data }
      : { ...data, time }
  } catch {
    return undefined // malformed line — never fatal
  }
}

/** Extract the invoked skill name from a `tool/call` whose name is `skill`. */
export function skillNameOf(record: ToolCallRecord): string | undefined {
  if (record.name !== 'skill') return undefined
  let args: unknown
  try {
    args = typeof record.arguments === 'string' ? JSON.parse(record.arguments) : record.arguments
  } catch {
    return undefined
  }
  if (args === null || typeof args !== 'object') return undefined
  const name = (args as { name?: unknown }).name
  return typeof name === 'string' && name.length > 0 ? name : undefined
}

/** Extract the skill name from a live `session/event` tool/call frame. */
export function skillNameOfLiveEvent(event: SessionEvent): string | undefined {
  if (event.type !== 'tool/call') return undefined
  return skillNameOf(event.data as unknown as ToolCallRecord)
}

/** Reject stale or misspelled config keys before defaults can hide them. */
function validateConfigKeys(config: Config): void {
  const known = new Set(['persist'])
  for (const key of Object.keys(config)) {
    if (!known.has(key)) {
      throw new Error(`SkillStatsConfig: unknown key "${key}" (no settings are supported)`)
    }
  }
}

/** One structurally complete Zstandard frame's byte range. */
interface ZstdFrameRange { start: number; end: number }

/**
 * Scan a DSH session log (concatenated zstd frames) for complete frame
 * ranges. Mirrors the harness's own frame walk: frame magic + descriptor +
 * block chain + checksum. Pure Node Buffer parsing — no external tools.
 * @param buffer - raw session log bytes.
 * @returns complete frame ranges in file order.
 */
function scanZstdFrames(buffer: Buffer): ZstdFrameRange[] {
  const frames: ZstdFrameRange[] = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) break
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    offset += 4
    if (offset === buffer.length) break
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) break // reserved header bit — stop
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) break
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return frames
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) break // reserved block type
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return frames
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return frames
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

/**
 * Decompress a DSH session log to plaintext. DSH logs are concatenated zstd
 * frames (append mode); Node's zlib zstd decompresses a single frame only, so
 * the frame scan runs first and each complete frame is decompressed in turn.
 * Pure Node built-ins (node:zlib) — no external binaries, cross-platform.
 * @param path - absolute path to session.jsonl(.zstd).
 * @returns the full plaintext log.
 */
async function readSessionText(path: string): Promise<string> {
  if (!path.endsWith('.zstd')) return readFile(path, 'utf8')
  const buffer = await readFile(path)
  const frames = scanZstdFrames(buffer)
  const chunks: string[] = []
  for (const frame of frames) {
    try {
      const plain = await new Promise<Buffer>((resolve, reject) => {
        zstdDecompress(buffer.subarray(frame.start, frame.end), (err, out) => {
          if (err) reject(err)
          else resolve(out)
        })
      })
      chunks.push(plain.toString('utf8'))
    } catch {
      // One corrupt frame must not abort the whole log.
    }
  }
  return chunks.join('')
}

/** One skill's stats row in the API response. */
interface StatsRow {
  name: string
  invocations: number
  sessions: number
  firstUsedAt: number | null
  lastUsedAt: number | null
  /** True when the skill appears in observed logs but is no longer registered. */
  deleted: boolean
  /** Every observed invocation time (epoch ms, ascending); trend plots read this. */
  callTimes: number[]
}

/**
 * Skill-stats service state. `table` maps skill name → stats; `sessionSkills`
 * maps skill name → set of session ids already counted (dedup for sessions).
 */
export class SkillStatsService extends Service {
  /** skill name → aggregate stats. */
  private readonly table = new Map<string, SkillStats>()
  /** skill name → session ids already counted (session dedup). */
  private readonly sessionSkills = new Map<string, Set<string>>()
  /** session id → skill name → within-session stats. */
  private readonly sessionSkillCounts = new Map<string, Map<string, SessionSkillStats>>()
  /** absolute log path → replay watermark (skip replay when unchanged). */
  private readonly fileWatermarks = new Map<string, FileWatermark>()
  /** Absolute path of the persisted stats file. */
  private readonly statsFile: string
  /** Whether persistence is enabled (disabled in tests/ephemeral surfaces). */
  private readonly persistEnabled: boolean = true
  /** Root context (captured so archived lookup does not depend on the base class). */
  private readonly rootCtx: Context
  /** Whether the startup replay (including any incremental pass) has settled.
   * The API serves snapshots before this flips, so clients show a loading
   * state instead of mistaking a partial replay for an empty session. */
  private replaySettled = false
  /** Session ids whose data is usable right now: restored from the snapshot,
   * replayed by the startup pass, recorded live, or lazily replayed on
   * demand. Per-session views show data as soon as their session is in here
   * instead of waiting for the whole replay to settle. */
  private readonly readySessions = new Set<string>()
  /** Session ids the startup pass is currently re-reading (revoked but not
   * yet re-replayed). Per-session requests yield to the pass instead of
   * racing a second decompression of the same log. */
  private readonly startupReplayingSessions = new Set<string>()

  static inject = ['sessions']

  /**
   * Number of archived sessions among those that invoked at least one skill.
   * Requires the optional `workspace` service; without it (or without any
   * archived sessions) returns 0. Archived session logs stay on disk, so
   * their skill calls are already counted — this number only labels the
   * provenance of the aggregate.
   */
  archivedSessionCount(): number {
    // cordis exposes services through ctx.get(name); direct property access on
    // the proxied context may behave differently. Absence of the workspace
    // service (or of its state) is not a stats failure — return 0.
    let archivedIds: readonly string[] | undefined
    try {
      const workspace = this.rootCtx.get('workspace') as { archivedSessionIds?: readonly string[] } | undefined
      archivedIds = workspace?.archivedSessionIds
    } catch {
      return 0
    }
    if (archivedIds === undefined) return 0
    const archivedSet = new Set(archivedIds)
    let count = 0
    for (const sessionId of this.sessionSkillCounts.keys()) {
      if (archivedSet.has(sessionId)) count += 1
    }
    return count
  }

  /**
   * Names of skills that appear in the observed logs but no longer exist on
   * disk in any workspace or global skill root. A skill counts as current if
   * its directory exists anywhere — the active workspace must not hide skills
   * living in a sibling workspace.
   */
  async deletedSkillNames(): Promise<Set<string>> {
    const observed = new Set(this.table.keys())
    if (observed.size === 0) return observed
    // A skill counts as current if it lives on disk in any workspace or
    // global skill root, OR is registered live on the `skills` service
    // (bundled/plugin-injected skills such as dsh-visualize's provider
    // have no on-disk directory, so disk alone would falsely mark them
    // deleted). When neither source is knowable, report none deleted.
    const current = await this.currentSkillNamesLive()
    if (current === null) return new Set() // nothing knowable — report none deleted
    const deleted = new Set<string>()
    for (const name of observed) {
      if (!current.has(name)) deleted.add(name)
    }
    return deleted
  }

  /**
   * Names of skills currently present — the union of the on-disk skill
   * directories (across every workspace and global root) and the live
   * `skills` service registry. `null` when neither source is knowable
   * (no readable skill root and no registry listing).
   */
  async currentSkillNamesLive(): Promise<Set<string> | null> {
    const names = new Set<string>()
    let anySource = false
    const onDisk = await this.currentSkillNamesOnDisk()
    if (onDisk.size > 0) {
      anySource = true
      for (const name of onDisk) names.add(name)
    }
    const registered = await this.currentSkillNames()
    if (registered !== null) {
      anySource = true
      for (const name of registered) names.add(name)
    }
    return anySource ? names : null
  }

  /**
   * Names of skills currently registered (from the optional `skills` service),
   * or null when the service is unavailable. Listing failure → null (callers
   * decide how to treat it).
   */
  async currentSkillNames(): Promise<Set<string> | null> {
    try {
      const skills = this.rootCtx.get('skills') as { list?: (opts?: unknown) => Promise<{ name: string }[]> } | undefined
      if (skills?.list === undefined) return null
      const list = await skills.list()
      return new Set(list.map(s => s.name))
    } catch {
      return null
    }
  }

  /**
   * Names of skills that exist on disk across every workspace and the global
   * skill roots. This is the deletion authority: a skill counts as "current"
   * if its directory exists anywhere, regardless of the active workspace.
   */
  async currentSkillNamesOnDisk(): Promise<Set<string>> {
    const names = new Set<string>()
    // Global roots first.
    const home = resolveDshHome()
    const agentHome = join(homedir(), '.agents')
    const globalRoots = [join(home, 'skills'), join(agentHome, 'skills')]
    // Every registered workspace's project skill root.
    const workspaceRoots: string[] = []
    try {
      const workspace = this.rootCtx.get('workspace') as { list?: () => { path?: string }[] } | undefined
      if (workspace?.list !== undefined) {
        for (const ws of workspace.list()) {
          if (typeof ws.path === 'string') workspaceRoots.push(join(ws.path, '.dsh', 'skills'))
        }
      }
    } catch {
      // workspace service unavailable — global roots only
    }
    for (const root of [...globalRoots, ...workspaceRoots]) {
      try {
        const entries = await readdir(root, { withFileTypes: true })
        for (const entry of entries) {
          if (entry.isDirectory()) names.add(entry.name)
        }
      } catch {
        // missing or unreadable root — skip
      }
    }
    return names
  }

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'skillStats')
    this.rootCtx = ctx
    this.persistEnabled = config.persist !== false
    validateConfigKeys(config)

    // Live subscription: count skill invocations as they land.
    ctx.on('session/event', (session, event) => {
      const name = skillNameOfLiveEvent(event)
      if (name !== undefined) {
        this.record(name, session.header.id, event.time ?? Date.now())
      }
    })

    // Persisted stats file under the plugin data directory.
    const dshHome = resolveDshHome()
    this.statsFile = join(dshHome, PLUGIN_DIR, STATS_FILE)

    // Replay: restore the persisted snapshot, then incrementally replay only
    // session logs whose file changed since the last save. Live events during
    // this window are folded into the same maps, so a session that keeps
    // growing is covered by the live path once this process is up.
    const sessionsRoot = join(dshHome, SESSIONS_DIR)
    void (async () => {
      let replayed = 0
      try {
        if (this.persistEnabled) await this.restore()
        const logs = await scanSessionLogs(sessionsRoot)
        for (const logPath of logs) {
          try {
            if (this.persistEnabled && !(await this.needsReplay(logPath))) continue
            // Revoke this file's previous contribution first so a changed
            // file replays cleanly instead of double counting.
            if (this.persistEnabled) this.revokeContribution(logPath)
            // Session id: the directory basename (session-<uuid>).
            const sessionId = logPath.split('/').slice(-2, -1)[0] ?? logPath
            // Revocation emptied this session's rows; it is not usable again
            // until the re-replay below lands. Without this, a per-session
            // request in the decompression window would see an empty table
            // (ready still true from the snapshot) and read as "no skills
            // used" instead of a loading state.
            this.readySessions.delete(sessionId)
            this.startupReplayingSessions.add(sessionId)
            try {
              const text = await readSessionText(logPath)
              const contributions = this.replaySession(sessionId, text)
              if (this.persistEnabled) await this.markReplayed(logPath, contributions)
              replayed += 1
            } finally {
              // Always clear the in-flight marker, even when the file fails.
              this.startupReplayingSessions.delete(sessionId)
              // The session's data is usable again after its file is replayed
              // (or fails), regardless of how many other logs remain.
              this.readySessions.add(sessionId)
            }
          } catch {
            // One unreadable log must not abort the whole replay.
          }
        }
        if (this.persistEnabled) await this.save()
        ctx.logger?.info?.(`skill-stats: replayed ${replayed} changed session log(s)`)
      } catch (error) {
        ctx.logger?.warn?.(`skill-stats: replay failed: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        this.replaySettled = true
        // Let the client refresh once the historical snapshot is complete.
        ctx.emit(REPLAY_DONE_EVENT, { replayed })
      }
    })()

    // Save on exit so a later start resumes from a fresh watermark.
    if (this.persistEnabled) {
      const saveOnExit = (): void => { void this.save() }
      process.on('SIGTERM', saveOnExit)
      process.on('SIGINT', saveOnExit)
    }

    // API (optional; requires webServer).
    ctx.inject(['webServer'], (webCtx) => {
      const handler = async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (url.pathname !== '/skill-stats/api/stats' || req.method !== 'GET') {
          res.writeHead(404).end()
          return
        }
        const sessionId = url.searchParams.get('sessionId') ?? undefined
        // Deleted marking applies to both views: the session view shows what
        // this session used (deleted or not), the global view the full table.
        const deleted = await this.deletedSkillNames()
        const scope = url.searchParams.get('scope') ?? 'all'
        let rows: StatsRow[]
        let sessionReady = false
        if (sessionId !== undefined) {
          // Per-session view: only skills actually used in this session. The
          // session's own log is replayed on demand when the startup scan has
          // not processed it yet (e.g. created after startup), so this view
          // never waits for the whole replay to settle.
          let ready = this.readySessions.has(sessionId)
          if (!ready) ready = await this.tryReplaySessionOnDemand(sessionId)
          sessionReady = ready
          const sessionTable = this.sessionSkillsOf(sessionId)
          rows = sessionTable === undefined
            ? []
            : [...sessionTable.values()].map(s => ({
              name: s.name,
              invocations: s.invocations,
              sessions: 1,
              firstUsedAt: s.firstUsedAt ?? null,
              lastUsedAt: s.lastUsedAt ?? null,
              deleted: deleted.has(s.name),
              callTimes: s.callTimes ?? [],
            }))
        } else if (scope === 'current') {
          // Current-only view (settings panel): every skill that exists on
          // disk across all workspaces or is registered live (bundled/
          // plugin-injected skills), zero-usage included, deleted absent.
          const current = await this.currentSkillNamesLive()
          const observed = this.snapshot()
          if (current === null) {
            // Neither a readable skill root nor a registry listing — show
            // the observed skills minus the deleted ones.
            rows = [...observed.values()]
              .filter(s => !deleted.has(s.name))
              .map(s => ({
                name: s.name,
                invocations: s.invocations,
                sessions: s.sessions,
                firstUsedAt: s.firstUsedAt ?? null,
                lastUsedAt: s.lastUsedAt ?? null,
                deleted: false,
                callTimes: s.callTimes ?? [],
              }))
          } else {
            rows = [...current].map(name => {
              const s = observed.get(name)
              return {
                name,
                invocations: s?.invocations ?? 0,
                sessions: s?.sessions ?? 0,
                firstUsedAt: s?.firstUsedAt ?? null,
                lastUsedAt: s?.lastUsedAt ?? null,
                deleted: false,
                callTimes: s?.callTimes ?? [],
              }
            })
          }
        } else {
          // Global view: every observed skill, including never-replayed ones.
          rows = [...this.snapshot().values()].map(s => ({
            name: s.name,
            invocations: s.invocations,
            sessions: s.sessions,
            firstUsedAt: s.firstUsedAt ?? null,
            lastUsedAt: s.lastUsedAt ?? null,
            deleted: deleted.has(s.name),
            callTimes: s.callTimes ?? [],
          }))
        }
        // Sort: live skills first by most-recent use (desc), deleted always last.
        rows.sort((a, b) => {
          if (a.deleted !== b.deleted) return a.deleted ? 1 : -1
          return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)
        })
        // Invocation times must read chronologically no matter which session
        // each call came from — replay folds logs one session at a time, so
        // the raw series is grouped by session, not by time.
        for (const row of rows) row.callTimes.sort((a, b) => a - b)
        const archivedSessionCount = sessionId === undefined ? this.archivedSessionCount() : 0
        const body = JSON.stringify({
          skills: rows,
          sessionId: sessionId ?? null,
          archivedSessionCount,
          ready: sessionId !== undefined ? sessionReady : this.replaySettled,
          updatedAt: Date.now(),
        })
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body),
        })
        res.end(body)
      }
      webCtx.webServer.register({ kind: 'prefix', path: '/skill-stats', handler })
    })
  }

  /** Full snapshot of the current aggregate table. */
  snapshot(): SkillStatsSnapshot {
    return new Map(this.table)
  }

  /** Stats for one skill, or undefined when never observed. */
  get(name: string): SkillStats | undefined {
    return this.table.get(name)
  }

  /**
   * Replay one session log file and fold its `skill` tool calls into the
   * table. Idempotent per (sessionId) call — callers pass the session id.
   * @param sessionId - session identity (dedup key, not the file path).
   * @param text - decompressed JSONL text of the session log.
   */
  /**
   * Replay one session log file and fold its `skill` tool calls into the
   * table. Returns the per-skill invocation counts this file contributed,
   * so an incremental re-replay can revoke the previous pass first.
   * @param sessionId - session identity (dedup key, not the file path).
   * @param text - decompressed JSONL text of the session log.
   */
  replaySession(sessionId: string, text: string): Map<string, number[]> {
    const contributions = new Map<string, number[]>()
    for (const line of text.split('\n')) {
      const record = parseToolCall(line)
      if (record === undefined) continue
      const name = skillNameOf(record)
      if (name === undefined) continue
      this.record(name, sessionId, record.time ?? 0)
      const times = contributions.get(name) ?? []
      times.push(record.time ?? 0)
      contributions.set(name, times)
    }
    return contributions
  }

  /**
   * Revoke one file's previously recorded contributions from the aggregate
   * and per-session tables, so a changed file can be replayed cleanly.
   *
   * Revocation is scoped by the file's session id and uses the session's
   * actually-recorded call times (not the watermark): live `session/event`
   * recordings made while the process runs are NOT reflected in the
   * watermark's contribution snapshot, so revoking from the watermark alone
   * would leave those counts in place and the subsequent full replay would
   * double-count them. Draining the per-session table makes the replay exact
   * regardless of which path recorded the calls.
   * @param logPath - the file's absolute path (its session id is derived from the directory).
   */
  private revokeContribution(logPath: string): void {
    const sessionId = logPath.split('/').slice(-2, -1)[0] ?? logPath
    const sessionTable = this.sessionSkillCounts.get(sessionId)
    if (sessionTable === undefined) return
    for (const [name, row] of sessionTable) {
      // The session's own recorded count for this skill — the authoritative
      // removal amount. Using `callTimes.length` would under-revoke when the
      // aggregate carries phantom counts (invocations recorded without a
      // usable timestamp), leaving ghosts that accumulate across restarts.
      // `row.invocations` is the full number of times this session invoked
      // the skill, whatever their timestamp availability.
      const count = row.invocations
      const times = row.callTimes ?? []
      const current = this.table.get(name)
      if (current !== undefined) {
        // Remove this session's contributed times from the trend series —
        // multiset subtraction: drop exactly the occurrences this session
        // recorded, so repeated timestamps are not over-removed.
        const remaining = [...(current.callTimes ?? [])]
        for (const t of times) {
          const i = remaining.indexOf(t)
          if (i >= 0) remaining.splice(i, 1)
        }
        const { callTimes: _dropped, ...rest } = current
        const next = {
          ...rest,
          invocations: Math.max(0, current.invocations - count),
          ...(remaining.length > 0 ? { callTimes: remaining } : {}),
        }
        if (next.invocations === 0 && next.sessions === 0 && remaining.length === 0) this.table.delete(name)
        else this.table.set(name, next)
      }
      // Session dedup set: recompute from the remaining per-session table.
      const known = new Set<string>()
      for (const [sid, inner] of this.sessionSkillCounts) {
        if (sid === sessionId) continue
        if (inner.has(name)) known.add(sid)
      }
      if (known.size === 0) this.sessionSkills.delete(name)
      else this.sessionSkills.set(name, known)
    }
    // Drain the per-session detail entirely — the following full replay of
    // this file re-populates it.
    this.sessionSkillCounts.delete(sessionId)
  }

  /** Record one invocation (shared by replay and live paths). */
  record(name: string, sessionId: string, time: number): void {
    const current = this.table.get(name) ?? emptySkillStats(name)
    const known = this.sessionSkills.get(name) ?? new Set<string>()
    const { next, sessions } = recordInvocation(current, sessionId, time, known)
    this.table.set(name, next)
    this.sessionSkills.set(name, sessions)
    // Per-session detail: session id → skill → within-session stats.
    const sessionTable = this.sessionSkillCounts.get(sessionId) ?? new Map<string, SessionSkillStats>()
    const prior = sessionTable.get(name)
    sessionTable.set(name, recordSessionSkill(prior, name, time))
    this.sessionSkillCounts.set(sessionId, sessionTable)
  }

  /** All session ids that invoked at least one skill. */
  sessionIds(): string[] {
    return [...this.sessionSkillCounts.keys()]
  }

  /**
   * Per-session skill usage for one session, or undefined when the session
   * has no recorded skill invocations.
   */
  sessionSkillsOf(sessionId: string): SessionSkillSnapshot | undefined {
    const table = this.sessionSkillCounts.get(sessionId)
    return table === undefined ? undefined : new Map(table)
  }

  /**
   * Replay one session's log on demand — the per-session API hits this for a
   * session the startup scan has not processed yet (created after startup, or
   * absent from the persisted snapshot). Revokes any prior contribution first
   * so an overlap with the startup pass stays exact, then records a watermark
   * so a later startup pass skips the file.
   */
  private async tryReplaySessionOnDemand(sessionId: string): Promise<boolean> {
    // The startup pass is already re-reading this session's log; yield to it
    // instead of racing a second decompression of the same file.
    if (this.startupReplayingSessions.has(sessionId)) return false
    const logPath = await findSessionLog(sessionId)
    if (logPath === undefined) return false
    try {
      if (this.persistEnabled) this.revokeContribution(logPath)
      // Same revoke-window rule as the startup pass: rows are emptied until
      // the replay below lands, so the session is not ready in between.
      this.readySessions.delete(sessionId)
      const text = await readSessionText(logPath)
      const contributions = this.replaySession(sessionId, text)
      if (this.persistEnabled) await this.markReplayed(logPath, contributions)
      this.readySessions.add(sessionId)
      return true
    } catch {
      return false // unreadable log — treated as not ready
    }
  }

  /** Restore the persisted snapshot (table, per-session detail, watermarks). */
  private async restore(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.statsFile, 'utf8')) as unknown
      const state = parseState(raw)
      if (state === null) return
      const maps = stateToMaps(state)
      this.table.clear()
      this.sessionSkillCounts.clear()
      this.fileWatermarks.clear()
      for (const [name, stats] of maps.table) this.table.set(name, stats)
      for (const [sid, inner] of maps.sessionSkillCounts) {
        this.sessionSkillCounts.set(sid, inner)
        // Snapshot sessions are usable immediately: per-session views show
        // restored data while the startup replay refreshes changed files.
        this.readySessions.add(sid)
        for (const name of inner.keys()) {
          const known = this.sessionSkills.get(name) ?? new Set<string>()
          known.add(sid)
          this.sessionSkills.set(name, known)
        }
      }
      for (const [path, wm] of maps.fileWatermarks) this.fileWatermarks.set(path, wm)
      // Self-heal: the aggregate `table` must equal the sum of the per-session
      // rows. An older bug revoke-under-counted phantom invocations (counts
      // without timestamps) that survive restarts; detect any mismatch and
      // reset everything so the startup replay rebuilds from the logs exactly.
      // Replay only re-reads changed files, so an inconsistent snapshot must
      // be dropped wholesale here — otherwise the ghosts persist forever.
      if (!this.aggregateConsistent()) {
        this.rootCtx.logger?.warn?.('skill-stats: aggregate/per-session mismatch — rebuilding from session logs')
        this.table.clear()
        this.sessionSkillCounts.clear()
        this.sessionSkills.clear()
        this.readySessions.clear()
        this.fileWatermarks.clear()
      } else {
        this.rootCtx.logger?.info?.(`skill-stats: restored snapshot (${this.table.size} skills)`)
      }
    } catch {
      // Missing or corrupt state file is an empty start, not a failure.
    }
  }

  /** True when every aggregate row equals the sum of its per-session rows
   * (counts and timestamp counts both). Mismatch means a corrupted snapshot. */
  private aggregateConsistent(): boolean {
    const byName = new Map<string, { inv: number; times: number }>()
    for (const inner of this.sessionSkillCounts.values()) {
      for (const [name, row] of inner) {
        const acc = byName.get(name) ?? { inv: 0, times: 0 }
        acc.inv += row.invocations
        acc.times += (row.callTimes ?? []).length
        byName.set(name, acc)
      }
    }
    for (const [name, stats] of this.table) {
      const acc = byName.get(name)
      if (acc === undefined) return false
      if (stats.invocations !== acc.inv) return false
      if ((stats.callTimes ?? []).length !== acc.times) return false
    }
    // Any per-session skill missing from the aggregate is also inconsistent.
    for (const name of byName.keys()) if (!this.table.has(name)) return false
    return true
  }

  /** Whether a log file changed since its last replay (new file → replay). */
  private async needsReplay(logPath: string): Promise<boolean> {
    try {
      const info = await stat(logPath)
      const wm = this.fileWatermarks.get(logPath)
      if (wm === undefined) return true
      return wm.size !== info.size || wm.mtimeMs !== info.mtimeMs
    } catch {
      return true // unreadable — let the caller's catch skip it
    }
  }

  /** Record a log file's replay watermark (size + mtime + per-skill contributions). */
  private async markReplayed(logPath: string, contributions: Map<string, number[]>): Promise<void> {
    try {
      const info = await stat(logPath)
      this.fileWatermarks.set(logPath, {
        size: info.size,
        mtimeMs: info.mtimeMs,
        contributions: Object.fromEntries(contributions),
      })
    } catch {
      // Cannot stat — leave no watermark so it replays next start.
    }
  }

  /** Persist the current state atomically (tmp + rename) under the plugin dir. */
  private async save(): Promise<void> {
    try {
      await mkdir(dirname(this.statsFile), { recursive: true })
      const state = buildState(this.table, this.sessionSkillCounts, this.fileWatermarks)
      const tmp = `${this.statsFile}.tmp`
      await writeFile(tmp, JSON.stringify(state, null, 2))
      const { rename } = await import('node:fs/promises')
      await rename(tmp, this.statsFile)
    } catch (error) {
      this.rootCtx.logger?.warn?.(`skill-stats: save failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** Scan DSH_HOME/sessions for session log files. */
export async function scanSessionLogs(sessionsRoot: string): Promise<string[]> {
  const files: string[] = []
  let workspaces: string[] = []
  try {
    const entries = await readdir(sessionsRoot, { withFileTypes: true })
    workspaces = entries.filter(e => e.isDirectory()).map(e => join(sessionsRoot, e.name))
  } catch {
    return files // sessions root missing → empty
  }
  for (const workspace of workspaces) {
    let entries: { isDirectory(): boolean; name: string }[] = []
    try {
      entries = await readdir(workspace, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const sessionDir = join(workspace, entry.name)
      for (const logName of LOG_NAMES) {
        const candidate = join(sessionDir, logName)
        try {
          await readFile(candidate, { encoding: 'utf8' }) // existence probe (zstd handled by caller)
          files.push(candidate)
          break // prefer the plaintext when both exist
        } catch {
          // not this log name; try the next
        }
      }
    }
  }
  return files
}

/**
 * Locate one session's log file across every workspace, or undefined when no
 * log exists (the per-session on-demand replay uses this). Prefers the
 * plaintext variant when both exist, mirroring {@link scanSessionLogs}.
 */
async function findSessionLog(sessionId: string): Promise<string | undefined> {
  const sessionsRoot = join(resolveDshHome(), SESSIONS_DIR)
  let workspaces: string[] = []
  try {
    const entries = await readdir(sessionsRoot, { withFileTypes: true })
    workspaces = entries.filter(e => e.isDirectory()).map(e => join(sessionsRoot, e.name))
  } catch {
    return undefined // sessions root missing
  }
  for (const workspace of workspaces) {
    const sessionDir = join(workspace, sessionId)
    for (const logName of LOG_NAMES) {
      const candidate = join(sessionDir, logName)
      try {
        const info = await stat(candidate)
        if (info.isFile()) return candidate
      } catch {
        // not this log name; try the next
      }
    }
  }
  return undefined
}

export default SkillStatsService
export { SESSIONS_DIR }
export type { SkillStats, SkillStatsSnapshot } from './store.ts'
