import { Button } from '@cloudflare/kumo'
import { BellSimple } from '@phosphor-icons/react'
import type { OrbitSource } from '@gadgets/workshop-shared/api'
import { useFollowUps } from './followUpContext'
import { isOpen, sameSource } from './followUps'

export const OrbitMessageActions = ({ source, text }: { source: OrbitSource; text: string }) => {
  const { state, edit } = useFollowUps()
  const existing = state.followUps?.find(item => sameSource(item.source, source))
  const start = () => {
    const timeZone = state.settings.timeZone ?? state.settings.dailyBrief?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    edit(existing
      ? { action: 'save', source, title: existing.title, timeZone: existing.timeZone, dueAt: existing.dueAt, revision: existing.revision }
      : { action: 'save', source, title: text.trim().replace(/\s+/g, ' ').slice(0, 160), dueAt: Date.now() + 3600000, timeZone })
  }
  return existing && !isOpen(existing)
    ? <span className="mt-1 text-xs text-kumo-subtle">Follow-up {existing.status}</span>
    : <Button className="mt-1" variant="ghost" size="xs" icon={BellSimple} onClick={start}>
        {existing ? 'Edit follow-up' : 'Follow up'}
      </Button>
}
