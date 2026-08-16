/**
 * Skill stats settings panel (settings.section): the full current-skill table
 * with zero-usage rows included, deleted skills absent, plus a per-skill SVG
 * trend line over its invocation times. Reads the global stats API
 * (`?scope=current`).
 *
 * Trend axes: X = invocation time (first → last), Y = call ordinal (1..N,
 * cumulative). The slope therefore reflects call density — steep = bursty,
 * flat = sparse. Thumbnail in the table; clicking a row opens the large view.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TrendChart } from './trendChart.tsx'

/** One row from the current-scope stats API. */
interface CurrentSkillRow {
  name: string
  invocations: number
  sessions: number
  firstUsedAt: number | null
  lastUsedAt: number | null
  deleted: boolean
  callTimes: number[]
}

/** Sortable column keys. */
type SortKey = 'name' | 'invocations' | 'sessions' | 'firstUsedAt' | 'lastUsedAt'
type SortDir = 'asc' | 'desc'

/** Column headers in display order. */
const COLUMNS: { key: SortKey; label: string; align?: 'right' }[] = [
  { key: 'name', label: '技能' },
  { key: 'invocations', label: '次数', align: 'right' },
  { key: 'sessions', label: '会话', align: 'right' },
  { key: 'firstUsedAt', label: '首次' },
  { key: 'lastUsedAt', label: '最近' },
]

/** Props: the settings section receives no owner props; data comes via fetch. */
export interface SkillStatsPanelProps {
  children?: never
}

/** Format an epoch-ms timestamp as a compact local date-time. */
function formatTime(ms: number | null): string {
  if (ms === null) return '—'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Filter call times to the last N days (null = all). */
function filterByRange(times: number[], rangeDays: number | null): number[] {
  if (rangeDays === null) return times
  const cutoff = Date.now() - rangeDays * 24 * 60 * 60 * 1000
  return times.filter(t => t >= cutoff)
}

/** The expanded row body: filtered large chart + per-call detail list. */
function renderExpanded(row: CurrentSkillRow, rangeDays: number | null): JSX.Element {
  const filtered = filterByRange(row.callTimes, rangeDays)
  const shown = filtered.length
  const total = row.callTimes.length
  return (
    <>
      {shown === 0 && (
        <div style={{ fontSize: 12, color: 'var(--dsw-alias-text-tertiary, #999)' }}>
          （该时间范围内无调用记录{rangeDays !== null && total > 0 ? `，共 ${total} 次在范围外` : ''}）
        </div>
      )}
      {shown > 0 && (
        <>
          <TrendChart times={filtered} width={520} height={160} showAxes />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 8 }}>
            {filtered.map((t, i) => (
              <span key={`${t}-${i}`} style={{ fontFamily: 'monospace', fontSize: 12 }}>
                第 {i + 1} 次：{formatTime(t)}
              </span>
            ))}
          </div>
        </>
      )}
    </>
  )
}

/** The settings section body. */
export function SkillStatsPanel(_props: SkillStatsPanelProps): JSX.Element {  const [rows, setRows] = useState<CurrentSkillRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [sortKey, setSortKey] = useState<SortKey>('lastUsedAt')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [expanded, setExpanded] = useState<string | null>(null)
  /** Time-range filter for the expanded skill: null = all, else days. */
  const [rangeDays, setRangeDays] = useState<number | null>(null)
  const refetch = useCallback(() => {
    void fetch('/skill-stats/api/stats?scope=current')
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data: { skills?: CurrentSkillRow[]; ready?: boolean }) => {
        setRows(data.skills ?? [])
        setReady(data.ready === true)
        setError(null)
      })
      .catch((err: Error) => {
        setError(err.message)
      })
  }, [])

  useEffect(() => {
    refetch()
  }, [refetch])

  // Refresh once the backend finishes its startup replay.
  useEffect(() => {
    const handler = (): void => refetch()
    window.addEventListener('dsh-skill-stats:replay-done', handler)
    return () => window.removeEventListener('dsh-skill-stats:replay-done', handler)
  }, [refetch])

  // Polling fallback: the replay-done DOM event only fires once at startup
  // and can be missed by a panel mounted later, which would leave the
  // "正在统计全部会话…" hint up forever. Keep polling while the backend is
  // not ready; stop as soon as it reports ready. A 60s cap bounds the worst
  // case to ~30 requests.
  useEffect(() => {
    if (ready) return
    const timer = window.setInterval(() => refetch(), 2000)
    const timeout = window.setTimeout(() => window.clearInterval(timer), 60000)
    return () => {
      window.clearInterval(timer)
      window.clearTimeout(timeout)
    }
  }, [ready, refetch])

  const onHeaderClick = (key: SortKey): void => {
    if (key === sortKey) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'))
    else { setSortKey(key); setSortDir('desc') }
  }

  const sorted = useMemo(() => {
    if (rows === null) return []
    const next = [...rows]
    next.sort((a, b) => {
      const av = a[sortKey]
      const bv = b[sortKey]
      if (sortKey === 'name') {
        const cmp = String(av).localeCompare(String(bv))
        return sortDir === 'asc' ? cmp : -cmp
      }
      const an = av === null || av === undefined ? Number.NEGATIVE_INFINITY : av as number
      const bn = bv === null || bv === undefined ? Number.NEGATIVE_INFINITY : bv as number
      const cmp = an - bn
      return sortDir === 'asc' ? cmp : -cmp
    })
    return next
  }, [rows, sortKey, sortDir])

  if (error !== null) {
    return <div style={{ padding: 16, color: 'var(--dsw-alias-text-danger, #d9534f)' }}>技能统计加载失败：{error}</div>
  }
  if (rows === null) {
    return <div style={{ padding: 16 }}>加载中…</div>
  }

  return (
    <div style={{ padding: 16, fontFamily: 'var(--dsh-font-family, inherit)' }}>
      {!ready && (
        <div style={{ fontSize: 12, color: 'var(--dsw-alias-text-tertiary, #888)', marginBottom: 8 }}>
          正在统计全部会话…（已加载部分数据，完成后自动更新）
        </div>
      )}
      <div style={{ fontSize: 13, color: 'var(--dsw-alias-text-tertiary, #888)', marginBottom: 8 }}>
        共 {rows.length} 个技能（含未使用）
      </div>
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
                  cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap',
                  color: sortKey === col.key ? 'var(--dsw-alias-text-accent, #4a7dd6)' : undefined,
                }}
              >
                {col.label}{sortKey === col.key ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
              </th>
            ))}
            <th style={{ padding: '6px 8px' }}>趋势</th>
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
                      onClick={() => {
                        if (isExpanded) setExpanded(null)
                        else { setExpanded(row.name); setRangeDays(null) }
                      }}
                      style={{
                        background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                        fontFamily: 'inherit', fontSize: 'inherit', textAlign: 'left', color: 'inherit',
                      }}
                    >
                      {isExpanded ? '▾ ' : '▸ '}{row.name}
                    </button>
                  </td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{row.invocations}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{row.sessions}</td>
                  <td style={{ padding: '6px 8px' }}>{formatTime(row.firstUsedAt)}</td>
                  <td style={{ padding: '6px 8px' }}>{formatTime(row.lastUsedAt)}</td>
                  <td style={{ padding: '6px 8px' }}>
                    <TrendChart times={row.callTimes} width={100} height={26} showAxes={false} maxPoints={10} />
                  </td>
                </tr>
                {isExpanded && (
                  <tr style={{ background: 'var(--dsw-alias-fill-tertiary, #f7f7f8)' }}>
                    <td colSpan={6} style={{ padding: '12px' }}>
                      <div style={{ marginBottom: 8, fontSize: 12, color: 'var(--dsw-alias-text-tertiary, #888)' }}>
                        调用趋势（横轴=时间，纵轴=第几次调用）
                      </div>
                      {/* Time-range filter: 1d / 3d / 7d / 30d / all */}
                      <div style={{ marginBottom: 10, display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
                        {[1, 3, 7, 30].map(days => (
                          <button
                            key={days}
                            type="button"
                            onClick={() => setRangeDays(days)}
                            style={{
                              padding: '2px 10px', borderRadius: 10, border: '1px solid var(--dsw-alias-border, #ccc)',
                              background: rangeDays === days ? 'var(--dsw-alias-text-accent, #4a7dd6)' : 'transparent',
                              color: rangeDays === days ? '#fff' : 'inherit', cursor: 'pointer',
                            }}
                          >
                            {days}天内
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => setRangeDays(null)}
                          style={{
                            padding: '2px 10px', borderRadius: 10, border: '1px solid var(--dsw-alias-border, #ccc)',
                            background: rangeDays === null ? 'var(--dsw-alias-text-accent, #4a7dd6)' : 'transparent',
                            color: rangeDays === null ? '#fff' : 'inherit', cursor: 'pointer',
                          }}
                        >
                          全部
                        </button>
                      </div>
                      {renderExpanded(row, rangeDays)}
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
