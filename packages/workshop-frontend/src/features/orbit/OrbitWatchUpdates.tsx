import { useEffect, useState } from 'react'
import { Binoculars } from '@phosphor-icons/react'
import { Link } from '@tanstack/react-router'
import type { OrbitWatchCheck } from '@gadgets/workshop-shared/api'
import { OrbitWatchLinks } from './OrbitWatchLinks'
import { useWatchOpens } from './useWatchOpens'

export const OrbitWatchUpdates = ({ checks, timestamp, workspaceId }: {
  checks: OrbitWatchCheck[]
  timestamp: Date
  workspaceId: string
}) => {
  const { onOpen } = useWatchOpens(workspaceId)
  const deadline = timestamp.getTime() + 60_000
  const [expired, setExpired] = useState(() => Date.now() >= deadline)
  useEffect(() => {
    if (expired || !checks.some(check => check.status === 'checking')) return
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()))
    return () => window.clearTimeout(timer)
  }, [checks, deadline, expired])
  return (
    <section aria-label="Watchlist updates" className="mt-3 w-full space-y-3 rounded-xl border border-kumo-line bg-kumo-elevated p-4">
      <h3 className="flex items-center gap-2 text-xs font-semibold text-kumo-subtle">
        <Binoculars size={16} className="text-kumo-brand" /> Public watchlist
      </h3>
      {checks.map(check => (
        <div key={check.topic} className="space-y-2 border-t border-kumo-line pt-3">
          <h4 className="break-words text-sm font-medium">{check.topic}</h4>
          {check.status === 'changed'
            ? <OrbitWatchLinks links={check.links} checkedAt={timestamp.getTime()} onOpen={onOpen} />
            : <p className="text-xs text-kumo-subtle" role="status">
              {check.status === 'checking' && !expired ? 'Checking…' : 'Couldn’t check'}
              {check.status === 'unavailable' && <> · <Link className="text-kumo-link underline" to="/gatekeepers">Check Web Search access</Link></>}
            </p>}
        </div>
      ))}
    </section>
  )
}
