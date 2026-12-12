import { useState } from 'react'
import { Button } from '@cloudflare/kumo'
import type { OrbitFollowUp } from '@gadgets/workshop-shared/api'
import { rpcFailureDescription } from '../../rpcErrors'
import { useOrbitActions } from './orbitActionContext'
import { isOpen, whenDue } from './followUps'

export const FollowUpRow = ({ item, reminder = false, now }: {
  item: OrbitFollowUp; reminder?: boolean; now: number
}) => {
  const { edit, view, change } = useOrbitActions()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const { title, dueAt, timeZone, source, revision, status } = item
  const run = async (action: 'done' | 'cancel' | 'snooze') => {
    if (saving) return
    setSaving(true)
    try {
      await change({ action, revision })
    } catch (err) {
      setError(rpcFailureDescription(err) ?? 'Please check Tasks before retrying.')
      setSaving(false)
    }
  }
  const overdue = isOpen(item) && dueAt <= now
  return (
    <div className="space-y-2 py-3 text-sm">
      <p className="break-words font-medium">{title}</p>
      <p className="text-xs text-kumo-subtle">
        <span className={overdue ? 'font-medium text-kumo-warning' : 'capitalize'}>{overdue ? 'Overdue' : status}</span>
        {' · '}{whenDue(item)}
      </p>
      <div className="flex flex-wrap items-center gap-1">
        {isOpen(item) && <>
          <Button size="xs" onClick={() => void run('done')} disabled={saving}>Done</Button>
          {overdue && <Button size="xs" onClick={() => void run('snooze')} disabled={saving}>Snooze 3h</Button>}
          {!reminder && <>
            <Button size="xs" variant="ghost" disabled={saving}
              onClick={() => edit({ action: 'save', source, revision, title, dueAt, timeZone })}>Edit</Button>
            <Button size="xs" variant="ghost" disabled={saving} onClick={() => void run('cancel')}>Cancel</Button>
          </>}
        </>}
        <Button size="xs" variant="ghost" onClick={() => view(source)}>{reminder ? 'Open task' : 'Source message'}</Button>
      </div>
      {error && <p role="alert" className="text-xs text-kumo-danger">{error}</p>}
    </div>
  )
}
