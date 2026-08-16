/**
 * Shared SVG trend chart for skill invocation times, used by both the
 * settings panel (global) and the conversation tab (per-session).
 *
 * Axes: X = invocation time (first → last), Y = call ordinal (1..N,
 * cumulative). The slope therefore reflects call density — steep = bursty,
 * flat = sparse. Thumbnails cap the point count (most recent N); the large
 * view uses all. A single invocation draws one centered dot (no line).
 */

/** Format a date-only label for the axis. */
export function formatDate(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * Trend chart: X = time (first→last), Y = call ordinal (1..N cumulative).
 * Returns null when there are no points at all; a single invocation draws
 * one centered dot (no line — there is nothing to connect).
 */
export function TrendChart({ times, width, height, showAxes, maxPoints }: {
  times: number[]; width: number; height: number; showAxes: boolean; maxPoints?: number
}): JSX.Element | null {
  // Thumbnails cap the point count (most recent N); the large view uses all.
  const data = maxPoints !== undefined && times.length > maxPoints ? times.slice(-maxPoints) : times
  if (data.length === 0) return null
  const min = Math.min(...data)
  const max = Math.max(...data)
  const span = max - min || 1
  const axisPad = showAxes ? { top: 8, right: 8, bottom: 18, left: 28 } : { top: 6, right: 6, bottom: 6, left: 6 }
  const innerW = width - axisPad.left - axisPad.right
  const innerH = height - axisPad.top - axisPad.bottom
  const x = (t: number): number => axisPad.left + ((t - min) / span) * innerW
  const y = (ordinal: number): number => axisPad.top + innerH - (ordinal / data.length) * innerH
  const points = data.map((t, i) => `${x(t).toFixed(1)},${y(i + 1).toFixed(1)}`).join(' ')
  // Single point: no line to draw — center the dot so it reads as "one
  // invocation" instead of hugging a corner.
  const single = data.length === 1
  const dotX = single ? axisPad.left + innerW / 2 : x(data[0]!)
  const dotY = single ? axisPad.top + innerH / 2 : y(1)
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ display: 'block' }}>
      {showAxes && (
        <>
          {/* X axis time labels: start and end dates */}
          <text x={axisPad.left} y={height - 4} fontSize="9" fill="var(--dsw-alias-text-tertiary, #999)">
            {formatDate(min)}
          </text>
          <text x={width - axisPad.right} y={height - 4} fontSize="9" fill="var(--dsw-alias-text-tertiary, #999)" textAnchor="end">
            {formatDate(max)}
          </text>
          {/* Y axis ordinal labels: 1 and N */}
          <text x={2} y={axisPad.top + 10} fontSize="9" fill="var(--dsw-alias-text-tertiary, #999)">
            {data.length}
          </text>
          <text x={2} y={height - axisPad.bottom} fontSize="9" fill="var(--dsw-alias-text-tertiary, #999)">
            1
          </text>
        </>
      )}
      {!single && (
        <polyline
          points={points}
          fill="none"
          stroke="var(--dsw-alias-text-accent, #4a7dd6)"
          strokeWidth={showAxes ? 2 : 1.5}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}
      {single
        ? <circle cx={dotX} cy={dotY} r={showAxes ? 3 : 2} fill="var(--dsw-alias-text-accent, #4a7dd6)" />
        : data.map((t, i) => (
          <circle key={`${t}-${i}`} cx={x(t)} cy={y(i + 1)} r={showAxes ? 3 : 2} fill="var(--dsw-alias-text-accent, #4a7dd6)" />
        ))}
    </svg>
  )
}
