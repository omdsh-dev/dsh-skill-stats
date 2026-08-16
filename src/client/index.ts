/**
 * dsh-skill-stats — client half.
 *
 * Registers a session skill-usage tab into the conversation view ring
 * ('conversation.view') and a global stats panel into the settings shell
 * ('settings.section').
 */

import type { Context } from 'cordis'
import type {} from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the settings shell's 'settings.section' SlotMap row.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { SkillUsageTab } from './SkillUsageTab.tsx'
import { SkillStatsPanel } from './SettingsPanel.tsx'

/** Client services required by the view tab. */
export const inject = ['slots', 'conversation']

/** Mount the session tab and the settings panel. */
export function apply(ctx: Context): void {
  // Forward the backend replay-done event to a DOM event the components listen to.
  ctx.on('skill-stats/replay-done', () => {
    window.dispatchEvent(new CustomEvent('dsh-skill-stats:replay-done'))
  })

  // Session skill-usage tab: deferred until the conversation view slot is declared.
  // order 50: kept after memory-evolve's tabs (20/21/22/35/40/45) so this tab
  // sits last in the session tab bar.
  ctx.effect(() => ctx.slots.inject('conversation.view', () =>
    ctx.slots.register({
      name: 'conversation.view',
      id: 'skill-usage',
      order: 50,
      label: '技能使用统计',
    }, SkillUsageTab),
  ), 'skill-stats: session usage tab')

  // Global stats panel in the settings shell.
  ctx.effect(() => ctx.slots.inject('settings.section', () =>
    ctx.slots.register({
      name: 'settings.section',
      id: 'skill-stats',
      order: 40,
      label: '技能统计',
    }, SkillStatsPanel),
  ), 'skill-stats: settings panel')
}

export { SkillUsageTab } from './SkillUsageTab.tsx'
export type { SkillUsageTabProps } from './SkillUsageTab.tsx'
export { SkillStatsPanel } from './SettingsPanel.tsx'
export type { SkillStatsPanelProps } from './SettingsPanel.tsx'
