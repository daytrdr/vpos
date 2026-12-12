import { Binoculars } from '@phosphor-icons/react'
import type { OrbitState } from '@gadgets/workshop-shared/api'
import { OrbitWatchLinks } from './OrbitWatchLinks'
import { useWatchOpens } from './useWatchOpens'

export const OrbitWatchHistory = ({ state, workspaceId }: { state: OrbitState; workspaceId: string }) => {
  const { watch, settings } = state
  const { opens, onOpen } = useWatchOpens(workspaceId)
  if (!settings.watchlist?.length) return null
  const { searches = 0, repeats = 0, updates = 0 } = watch ?? {}
  return (
    <section className="space-y-3 rounded-xl border border-kumo-line p-4">
      <h3 className="flex items-center gap-2 font-medium">
        <Binoculars size={18} className="text-kumo-brand" /> Public watchlist
        {state.nextBriefAt === undefined && <span className="text-xs text-kumo-subtle">Paused</span>}
      </h3>
      {settings.watchlist.map(topic => {
        const snapshot = watch?.snapshots.find(s => s.topic === topic)
        return (
          <details key={topic} className="space-y-3 border-t border-kumo-line pt-3">
            <summary className="cursor-pointer break-words text-sm">{topic}
              <span className="mt-1 block text-xs text-kumo-subtle">{snapshot
                ? 'Last checked ' + new Date(snapshot.checkedAt).toLocaleString() : 'No successful checks yet'}</span>
            </summary>
            {snapshot?.links.length
              ? <OrbitWatchLinks links={snapshot.links} checkedAt={snapshot.checkedAt} onOpen={onOpen} />
              : <p className="text-xs text-kumo-subtle">No sources yet.</p>}
          </details>
        )
      })}
      {searches > 0 && <p className="text-xs leading-5 text-kumo-subtle">
        {searches} searches · {updates} updates · {Math.round(repeats * 100 / searches)}% unchanged · {opens} links opened on this device
        {updates > 0 && <span className="block">About ${(0.0074 * searches / updates).toFixed(3)} per update at estimated OpenRouter rates.</span>}
      </p>}
    </section>
  )
}
