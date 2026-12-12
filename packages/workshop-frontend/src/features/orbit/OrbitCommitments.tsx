import { useEffect, useState } from 'react'
import { useOrbitActions } from './orbitActionContext'
import { FollowUpRow } from './FollowUpRow'
import { isOpen } from './followUps'

export const OrbitCommitments = () => {
  const { state } = useOrbitActions()
  const items = state.followUps ?? []
  const open = items.filter(isOpen).toSorted((a, b) => a.dueAt - b.dueAt)
  const history = items.filter(item => !isOpen(item))
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  return (
    <section className="rounded-xl border border-kumo-line px-4 py-3">
      <h3 className="font-semibold">Follow-ups <span className="text-xs text-kumo-subtle">· {open.length} open</span></h3>
      {!open.length && <p className="mt-1 text-xs leading-5 text-kumo-subtle">
        Choose Follow up under a message you wrote to get a reminder here in Orbit.
      </p>}
      <div className="divide-y divide-kumo-line">
        {open.map(item => <FollowUpRow key={item.revision} item={item} now={now} />)}
      </div>
      {!!history.length && <details className="mt-2">
        <summary className="cursor-pointer text-xs text-kumo-subtle">Recently closed ({history.length})</summary>
        {history.map(item => <FollowUpRow key={item.revision} item={item} now={now} />)}
      </details>}
    </section>
  )
}
