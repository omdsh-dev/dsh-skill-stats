import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session'
import { SkillStatsService } from '../src/stats.ts'

/** Build a context with SessionStore + our service; return the service. */
async function harness(): Promise<{ ctx: Context; service: SkillStatsService }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SkillStatsService, { persist: false })
  const service = ctx.get('skillStats') as SkillStatsService
  return { ctx, service }
}

/** Append a skill tool call to a session, as the real agent loop does. */
function appendSkillCall(session: Session, skillName: string): void {
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId: CallId('call_skill'),
    name: 'skill',
    arguments: JSON.stringify({ name: skillName }),
  })
}

describe('SkillStatsService live subscription', () => {
  it('counts a skill invocation appended to a live session', async () => {
    const { ctx, service } = await harness()
    const session = ctx.sessions.create()
    appendSkillCall(session, 'file-dsh-issue')
    expect(service.get('file-dsh-issue')?.invocations).toBe(1)
  })

  it('ignores non-skill tool calls', async () => {
    const { ctx, service } = await harness()
    const session = ctx.sessions.create()
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: CallId('call_bash'),
      name: 'bash',
      arguments: JSON.stringify({ command: 'ls' }),
    })
    expect(service.snapshot().size).toBe(0)
  })

  it('ignores skill calls with malformed arguments', async () => {
    const { ctx, service } = await harness()
    const session = ctx.sessions.create()
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: CallId('call_bad'),
      name: 'skill',
      arguments: 'not-json',
    })
    expect(service.snapshot().size).toBe(0)
  })

  it('dedups sessions and accumulates invocations', async () => {
    const { ctx, service } = await harness()
    const a = ctx.sessions.create()
    const b = ctx.sessions.create()
    appendSkillCall(a, 'file-dsh-issue')
    appendSkillCall(a, 'file-dsh-issue') // same session again
    appendSkillCall(b, 'file-dsh-issue') // new session
    const stats = service.get('file-dsh-issue')
    expect(stats?.invocations).toBe(3)
    expect(stats?.sessions).toBe(2)
  })

  it('records distinct skills independently', async () => {
    const { ctx, service } = await harness()
    const session = ctx.sessions.create()
    appendSkillCall(session, 'file-dsh-issue')
    appendSkillCall(session, 'github-issue-submission')
    expect(service.get('file-dsh-issue')?.invocations).toBe(1)
    expect(service.get('github-issue-submission')?.invocations).toBe(1)
  })

  it('exposes per-session skill usage and session listing', async () => {
    const { ctx, service } = await harness()
    const a = ctx.sessions.create()
    const b = ctx.sessions.create()
    const idA = a.header.id
    const idB = b.header.id
    appendSkillCall(a, 'file-dsh-issue')
    appendSkillCall(a, 'file-dsh-issue')
    appendSkillCall(b, 'wx-cli-usage')
    // Global aggregates.
    expect(service.get('file-dsh-issue')?.invocations).toBe(2)
    // Per-session view for A: only file-dsh-issue, count 2.
    const aView = service.sessionSkillsOf(idA)
    expect(aView?.get('file-dsh-issue')?.invocations).toBe(2)
    expect(aView?.get('wx-cli-usage')).toBeUndefined()
    // Per-session view for B: only wx-cli-usage.
    const bView = service.sessionSkillsOf(idB)
    expect(bView?.get('wx-cli-usage')?.invocations).toBe(1)
    expect(bView?.get('file-dsh-issue')).toBeUndefined()
    // Session listing includes both.
    expect(service.sessionIds().sort()).toEqual([idA, idB].sort())
  })
})
