/**
 * Skill usage tab (conversation.view): lists the skills actually used in the
 * current session, with invocation counts and times. Zero-usage skills are
 * deliberately absent here — the global stats panel shows the full picture.
 *
 * Sortable columns (click a header to toggle asc/desc); deleted skills are
 * always pinned to the bottom regardless of the active sort.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ConvViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { TrendChart } from './trendChart.tsx'

/** One row from the per-session stats API. */
interface SessionSkillRow {
  name: string
  invocations: number
  firstUsedAt: number | null
  lastUsedAt: number | null
  /** True when the skill is no longer registered (deleted). */
  deleted?: boolean
  /** Every invocation time within this session (epoch ms, ascending). */
  callTimes?: number[]
}

/** Sortable column keys. */
type SortKey = 'name' | 'invocations' | 'firstUsedAt' | 'lastUsedAt'
type SortDir = 'asc' | 'desc'

/** Column headers in display order. */
const COLUMNS: { key: SortKey; label: string; align?: 'right' }[] = [
  { key: 'name', label: '技能' },
  { key: 'invocations', label: '次数', align: 'right' },
  { key: 'firstUsedAt', label: '首次' },
  { key: 'lastUsedAt', label: '最近' },
]

/** Props: the framework standard kit for the session-scoped view slot. */
export type SkillUsageTabProps = ConvViewProps

/** Format an epoch-ms timestamp as a compact local date-time. */
function formatTime(ms: number | null): string {
  if (ms === null) return '—'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Render the expanded call-time list for one skill row. */
function renderCallTimes(row: SessionSkillRow): JSX.Element {
  const times = row.callTimes ?? []
  if (times.length === 0) {
    return <span style={{ color: 'var(--dsw-alias-text-tertiary, #999)' }}>（无调用时间记录）</span>
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {times.map((t, i) => (
        <span key={`${t}-${i}`} style={{ fontFamily: 'monospace' }}>
          第 {i + 1} 次：{formatTime(t)}
        </span>
      ))}
    </div>
  )
}

/** Render the expanded body: trend chart (no time-range filter here — that
 * is a global-panel feature) plus the per-call time list. */
function renderExpanded(row: SessionSkillRow): JSX.Element {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <TrendChart times={row.callTimes ?? []} width={520} height={160} showAxes />
      {renderCallTimes(row)}
    </div>
  )
}

/** Compare two rows by one key; null/undefined sorts last in desc, first in asc. */
function compareRows(a: SessionSkillRow, b: SessionSkillRow, key: SortKey, dir: SortDir): number {
  const av = a[key]
  const bv = b[key]
  if (key === 'name') {
    const cmp = String(av).localeCompare(String(bv))
    return dir === 'asc' ? cmp : -cmp
  }
  const an = av === null || av === undefined ? Number.NEGATIVE_INFINITY : av as number
  const bn = bv === null || bv === undefined ? Number.NEGATIVE_INFINITY : bv as number
  const cmp = an - bn
  return dir === 'asc' ? cmp : -cmp
}

/** The session skill-usage tab body. */
export function SkillUsageTab({ sessionId }: SkillUsageTabProps): JSX.Element {
  const [rows, setRows] = useState<SessionSkillRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sortKey, setSortKey] = useState<SortKey>('lastUsedAt')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [expanded, setExpanded] = useState<string | null>(null)
  // Latest sessionId for the refetch path (replay-done may fire while stale).
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId

  const refetch = useCallback(() => {
    const sid = sessionIdRef.current
    if (sid === undefined) return
    void fetch(`/skill-stats/api/stats?sessionId=${encodeURIComponent(sid)}`)
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data: { skills?: SessionSkillRow[]; ready?: boolean }) => {
        // Until the startup replay settles, a partial snapshot must not be
        // mistaken for "no skills used" — stay in the loading state instead.
        if (data.ready === true) {
          setRows(data.skills ?? [])
          setError(null)
        } else {
          setRows(null)
          setError(null)
        }
      })
      .catch((err: Error) => {
        setError(err.message)
      })
  }, [])

  useEffect(() => {
    setRows(null)
    setError(null)
    refetch()
  }, [sessionId, refetch])

  // Re-pull once the backend finishes its startup replay: the first fetch may
  // have raced the incremental scan and returned an empty snapshot.
  useEffect(() => {
    const handler = (): void => refetch()
    window.addEventListener('dsh-skill-stats:replay-done', handler)
    return () => window.removeEventListener('dsh-skill-stats:replay-done', handler)
  }, [refetch])

  // Polling fallback: when the backend is still settling (on-demand replay for
  // a session the startup scan has not processed), keep re-pulling until it
  // reports ready. The replay-done DOM event only fires once at startup and is
  // easily missed by a tab mounted later, which left the view stuck at
  // "加载中…" until the user switched tabs and back. Polling stops as soon as
  // data lands, so it costs nothing in the settled steady state. A 60s cap
  // bounds the worst case (backend never becomes ready) to ~30 requests.
  useEffect(() => {
    if (rows !== null || error !== null) return
    const timer = window.setInterval(() => refetch(), 2000)
    const timeout = window.setTimeout(() => window.clearInterval(timer), 60000)
    return () => {
      window.clearInterval(timer)
      window.clearTimeout(timeout)
    }
  }, [rows, error, refetch])

  /** Toggle a column: same key flips direction, new key starts descending. */
  const onHeaderClick = (key: SortKey): void => {
    if (key === sortKey) {
      setSortDir(d => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortKey(key)
      setSortDir('desc')
    }
  }

  /** Sorted view: live skills by the active key, deleted always last. */
  const sorted = useMemo(() => {
    if (rows === null) return []
    const live = rows.filter(r => r.deleted !== true)
    const deleted = rows.filter(r => r.deleted === true)
    live.sort((a, b) => compareRows(a, b, sortKey, sortDir))
    deleted.sort((a, b) => compareRows(a, b, sortKey, sortDir))
    return [...live, ...deleted]
  }, [rows, sortKey, sortDir])

  if (error !== null) {
    return <div style={{ padding: 16, color: 'var(--dsw-alias-text-danger, #d9534f)' }}>技能统计加载失败：{error}</div>
  }
  if (rows === null) {
    return <div style={{ padding: 16 }}>加载中…</div>
  }
  if (rows.length === 0) {
    return <div style={{ padding: 16 }}>本会话未使用任何技能</div>
  }

  return (
    <div style={{ padding: 16, fontFamily: 'var(--dsh-font-family, inherit)' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead>
          <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--dsw-alias-border, #ddd)' }}>
            {COLUMNS.map(col => (
              <th
                key={col.key}
                onClick={() => onHeaderClick(col.key)}
                style={{
                  padding: '6px 8px',
                  textAlign: col.align === 'right' ? 'right' : 'left',
                  cursor: 'pointer',
                  userSelect: 'none',
                  whiteSpace: 'nowrap',
                  color: sortKey === col.key ? 'var(--dsw-alias-text-accent, #4a7dd6)' : undefined,
                }}
              >
                {col.label}
                {sortKey === col.key ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
              </th>
            ))}
            <th style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>趋势</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map(row => {
            const isExpanded = expanded === row.name
            return (
              <Fragment key={row.name}>
                <tr style={{ borderBottom: '1px solid var(--dsw-alias-border-weak, #eee)' }}>
                  <td style={{ padding: '6px 8px', fontFamily: 'monospace' }}>
                    <button
                      type="button"
                      onClick={() => setExpanded(isExpanded ? null : row.name)}
                      style={{
                        background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                        fontFamily: 'inherit', fontSize: 'inherit', textAlign: 'left',
                        color: 'inherit',
                      }}
                    >
                      {isExpanded ? '▾ ' : '▸ '}{row.name}
                    </button>
                    {row.deleted === true && (
                      <span style={{
                        marginLeft: 8, fontSize: 11, padding: '1px 6px', borderRadius: 8,
                        background: 'var(--dsw-alias-badge-danger-bg, #fdecea)',
                        color: 'var(--dsw-alias-text-danger, #d9534f)',
                      }}>已删除</span>
                    )}
                  </td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{row.invocations}</td>
                  <td style={{ padding: '6px 8px' }}>{formatTime(row.firstUsedAt)}</td>
                  <td style={{ padding: '6px 8px' }}>{formatTime(row.lastUsedAt)}</td>
                  <td style={{ padding: '6px 8px' }}>
                    <TrendChart times={row.callTimes ?? []} width={120} height={26} showAxes={false} maxPoints={10} />
                  </td>
                </tr>
                {isExpanded && (
                  <tr style={{ background: 'var(--dsw-alias-fill-tertiary, #f7f7f8)' }}>
                    <td colSpan={5} style={{ padding: '8px 8px 10px 28px', fontSize: 12 }}>
                      {renderExpanded(row)}
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
