import { useContext } from 'react'
import { BellRinging } from '@phosphor-icons/react'
import type { AiChatMessage } from '@gadgets/workshop-shared/api'
import { OrbitActionContext } from './orbitActionContext'
import { FollowUpRow } from './FollowUpRow'

export const OrbitReminder = ({ message }: { message: Extract<AiChatMessage, { type: 'orbitReminder' }> }) => {
  const orbit = useContext(OrbitActionContext)
  return (
    <section className="w-full max-w-lg divide-y divide-kumo-line rounded-xl border border-kumo-line bg-kumo-elevated px-4">
      <h3 className="flex items-center gap-2 py-3 text-xs font-medium text-kumo-subtle">
        <BellRinging size={16} weight="duotone" className="shrink-0 text-kumo-brand" />
        {message.author.name} · Follow-up reminder · {message.timestamp.toLocaleString()}
      </h3>
      {message.items.map(({ revision, title }) => {
        const item = orbit?.state.followUps?.find(entry => entry.revision === revision)
        return item
          ? <FollowUpRow key={revision} item={item} now={Math.max(Date.now(), message.timestamp.getTime())} reminder />
          : <p key={revision} className="break-words py-3 text-sm text-kumo-subtle">{title} · {orbit ? 'Updated' : 'Open Orbit for details'}</p>
      })}
    </section>
  )
}
