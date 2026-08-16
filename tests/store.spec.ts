import { describe, expect, it } from 'vitest'
import { emptySkillStats, isZombie, recordInvocation, ZOMBIE_WINDOWS } from '../src/store.ts'

describe('skill stats store', () => {
  it('recordInvocation accumulates invocations and dedups sessions', () => {
    let stats = emptySkillStats('file-dsh-issue')
    let known = new Set<string>()
    const t1 = 1000
    const t2 = 2000
    ;({ next: stats, sessions: known } = recordInvocation(stats, 'session-a', t1, known))
    expect(stats.invocations).toBe(1)
    expect(stats.sessions).toBe(1)
    expect(stats.firstUsedAt).toBe(t1)
    expect(stats.lastUsedAt).toBe(t1)
    // same session again → invocations up, sessions unchanged
    ;({ next: stats, sessions: known } = recordInvocation(stats, 'session-a', t2, known))
    expect(stats.invocations).toBe(2)
    expect(stats.sessions).toBe(1)
    expect(stats.lastUsedAt).toBe(t2)
    // new session → sessions up
    ;({ next: stats, sessions: known } = recordInvocation(stats, 'session-b', t2 + 100, known))
    expect(stats.invocations).toBe(3)
    expect(stats.sessions).toBe(2)
  })

  it('recordInvocation ignores unknown (0) times without corrupting timestamps', () => {
    let stats = emptySkillStats('x')
    let known = new Set<string>()
    // First call with a real time.
    ;({ next: stats, sessions: known } = recordInvocation(stats, 's1', 5000, known))
    expect(stats.firstUsedAt).toBe(5000)
    expect(stats.lastUsedAt).toBe(5000)
    // Later call with unknown time (0) must not reset timestamps.
    ;({ next: stats, sessions: known } = recordInvocation(stats, 's1', 0, known))
    expect(stats.firstUsedAt).toBe(5000)
    expect(stats.lastUsedAt).toBe(5000)
    // A still-later call with a newer time advances lastUsedAt.
    ;({ next: stats, sessions: known } = recordInvocation(stats, 's2', 8000, known))
    expect(stats.firstUsedAt).toBe(5000)
    expect(stats.lastUsedAt).toBe(8000)
  })

  it('records call times for the trend series', () => {
    let stats = emptySkillStats('x')
    let known = new Set<string>()
    ;({ next: stats, sessions: known } = recordInvocation(stats, 's1', 1000, known))
    ;({ next: stats, sessions: known } = recordInvocation(stats, 's1', 3000, known))
    ;({ next: stats, sessions: known } = recordInvocation(stats, 's2', 2000, known))
    expect(stats.callTimes).toEqual([1000, 3000, 2000])
    expect(stats.invocations).toBe(3)
    // Unknown (0) times are skipped from the series.
    ;({ next: stats, sessions: known } = recordInvocation(stats, 's3', 0, known))
    expect(stats.callTimes).toEqual([1000, 3000, 2000])
    expect(stats.invocations).toBe(4)
  })

  it('isZombie flags never-used and stale skills', () => {
    // A realistic "now": 2026-08-07 (ms). Small values would underflow the
    // month-window arithmetic into negatives.
    const now = 1_784_000_000_000
    // never used → zombie
    expect(isZombie(emptySkillStats('x'), now, ZOMBIE_WINDOWS.week)).toBe(true)
    // used recently → not zombie
    let stats = emptySkillStats('y')
    ;({ next: stats } = recordInvocation(stats, 's', now - 1000, new Set()))
    expect(isZombie(stats, now, ZOMBIE_WINDOWS.week)).toBe(false)
    // used long ago → zombie
    let stale = emptySkillStats('z')
    ;({ next: stale } = recordInvocation(stale, 's', now - ZOMBIE_WINDOWS.month - 1000, new Set()))
    expect(isZombie(stale, now, ZOMBIE_WINDOWS.week)).toBe(true)
  })
})
