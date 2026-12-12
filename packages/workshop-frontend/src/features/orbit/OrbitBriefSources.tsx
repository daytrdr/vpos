import type { OrbitSource } from '@gadgets/workshop-shared/api'
import { useFollowUps } from './followUpContext'

export const OrbitBriefSources = ({ sources }: { sources: { title: string; source: OrbitSource }[] }) => {
  const { view } = useFollowUps()
  return (
    <details className="mt-2 text-xs text-kumo-subtle">
      <summary className="cursor-pointer">Follow-ups in this brief ({sources.length})</summary>
      {sources.map(({ source, title }) =>
        <button key={source.chatId + '-' + source.sequence} type="button" onClick={() => view(source)}
          className="block max-w-full truncate py-1 text-left text-kumo-link underline">{title}</button>)}
    </details>
  )
}
