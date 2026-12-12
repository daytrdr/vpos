import { useState } from 'react'
import { Button, Dialog, Input } from '@cloudflare/kumo'
import { orbitLocalTime } from '@gadgets/workshop-shared/orbit-time'
import { rpcFailureDescription } from '../../rpcErrors'
import { useOrbitActions } from './orbitActionContext'
import { exactMinute, type FollowUpDraft } from './followUps'

export const FollowUpEditor = ({ draft, onClose }: { draft: FollowUpDraft; onClose: () => void }) => {
  const { state, change } = useOrbitActions()
  const [title, setTitle] = useState(draft.title)
  const [zone, setZone] = useState(draft.timeZone)
  const [local, setLocal] = useState(() => orbitLocalTime(draft.dueAt, draft.timeZone))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    if (saving) return
    setSaving(true)
    try {
      const timeZone = zone.trim()
      const dueAt = exactMinute(local, timeZone)
      if (dueAt <= Date.now()) throw new Error('Choose a future time.')
      await change({ ...draft, title, timeZone, dueAt })
      onClose()
    } catch (err) {
      setError(rpcFailureDescription(err) ?? 'Please check the time and time zone.')
      setSaving(false)
    }
  }
  const quiet = state.settings.quietHours
  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !saving) onClose() }}>
      <Dialog size="lg" className="responsive-dialog max-h-[90dvh] overflow-auto p-6">
        <Dialog.Title className="text-lg font-semibold">{draft.revision ? 'Edit follow-up' : 'Confirm follow-up'}</Dialog.Title>
        <Dialog.Description className="mb-5 mt-1 text-sm text-kumo-subtle">
          One reminder in your main conversation. {quiet && `Quiet hours defer delivery from ${quiet.start} to ${quiet.end} (${state.settings.timeZone}).`}
        </Dialog.Description>
        <form className="flex flex-col gap-4" onSubmit={e => { e.preventDefault(); void save() }}>
          <Input label="Title" value={title} maxLength={160} required onChange={e => setTitle(e.target.value)} />
          <Input label="Date and time" type="datetime-local" value={local} required onChange={e => setLocal(e.target.value)} />
          <Input label="Time zone" value={zone} required placeholder="America/Chicago" onChange={e => setZone(e.target.value)} />
          {error && <p role="alert" className="text-sm text-kumo-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" disabled={saving} onClick={onClose}>Dismiss</Button>
            <Button type="submit" loading={saving} variant="primary" disabled={saving || !title.trim()}>
              {draft.revision ? 'Save changes' : 'Confirm'}
            </Button>
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  )
}
