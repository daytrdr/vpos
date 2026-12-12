import { Button } from '@cloudflare/kumo'
import { BellSimple, BookmarkSimple, EnvelopeSimple } from '@phosphor-icons/react'
import type { OrbitSource } from '@gadgets/workshop-shared/api'
import { useOrbitActions } from './orbitActionContext'
import { isOpen, sameSource } from './followUps'

export const OrbitMessageActions = ({ source, text }: { source: OrbitSource; text: string }) => {
  const { state, edit, openMemory, openMail } = useOrbitActions()
  const existing = state.followUps?.find(item => sameSource(item.source, source))
  const memory = state.memories?.find(item => sameSource(item.source, source))
  const start = () => {
    const timeZone = state.settings.timeZone ?? state.settings.dailyBrief?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    edit(existing
      ? { action: 'save', source, title: existing.title, timeZone: existing.timeZone, dueAt: existing.dueAt, revision: existing.revision }
      : { action: 'save', source, title: text.trim().replace(/\s+/g, ' ').slice(0, 160), dueAt: Date.now() + 3600000, timeZone })
  }
  return (
    <div className="mt-1 flex flex-wrap items-center justify-end gap-1">
      {existing && !isOpen(existing)
        ? <span className="text-xs text-kumo-subtle">Follow-up {existing.status}</span>
        : <Button variant="ghost" size="xs" icon={BellSimple} onClick={start}>
            {existing ? 'Edit follow-up' : 'Follow up'}
          </Button>}
      <Button variant="ghost" size="xs" icon={<BookmarkSimple weight={memory ? 'fill' : 'regular'} />}
        onClick={() => openMemory(memory
          ? { action: 'edit', revision: memory.revision, fact: memory.fact }
          : { action: 'remember', source, fact: text.trim().replace(/\s+/gu, ' ') })}>
        {memory ? 'Edit memory' : 'Remember this'}
      </Button>
      <Button variant="ghost" size="xs" icon={EnvelopeSimple} onClick={() => openMail({ source, text })}>
        Draft email
      </Button>
    </div>
  )
}
