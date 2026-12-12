import { useState } from 'react'
import { Button } from '@cloudflare/kumo'
import { rpcFailureDescription } from '../../rpcErrors'
import { useOrbitActions } from './orbitActionContext'
import { sameSource, whenDue, type FollowUpDraft } from './followUps'

export const OrbitSuggestion = ({ draft, dismissKey }: { draft: FollowUpDraft; dismissKey: string }) => {
  const { state, edit, view, change } = useOrbitActions()
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(dismissKey) === 'dismissed' } catch { return false }
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  if (hidden || state.followUps?.some(item => sameSource(item.source, draft.source))) return null
  const confirm = async () => {
    if (saving) return
    setSaving(true)
    try {
      await change(draft)
      setHidden(true)
    } catch (err) {
      setError(rpcFailureDescription(err) ?? 'Please check Tasks before retrying.')
      setSaving(false)
    }
  }
  const dismiss = () => {
    setHidden(true)
    try { localStorage.setItem(dismissKey, 'dismissed') } catch { /* Storage can be disabled. */ }
  }
  return (
    <section className="space-y-2 rounded-xl border border-kumo-line bg-kumo-elevated p-3 text-sm">
      <p className="text-xs font-medium text-kumo-subtle">Suggested follow-up · awaiting confirmation</p>
      <p className="break-words font-medium">{draft.title}</p>
      <p className="text-xs text-kumo-subtle">{whenDue(draft)}</p>
      <button type="button" className="text-xs text-kumo-link underline" onClick={() => view(draft.source)}>Your message</button>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" onClick={() => void confirm()} loading={saving} disabled={saving || draft.dueAt <= Date.now()}>Confirm</Button>
        <Button size="sm" disabled={saving} onClick={() => edit(draft)}>Change time</Button>
        <Button size="sm" variant="ghost" disabled={saving} onClick={dismiss}>Dismiss</Button>
      </div>
      {error && <p role="alert" className="text-xs text-kumo-danger">{error}</p>}
    </section>
  )
}
