import { useState } from 'react'
import { Button, Dialog, InputArea, useKumoToastManager } from '@cloudflare/kumo'
import { ORBIT_MEMORY_LENGTH, ORBIT_MEMORY_LIMIT, type OrbitMemoryChange } from '@gadgets/workshop-shared/api'
import { rpcFailureDescription } from '../../rpcErrors'
import { useOrbitActions, type MemoryDraft } from './orbitActionContext'

export const MemoryDialog = ({ draft, onSave, onClose }: {
  draft: MemoryDraft
  onSave: (input: OrbitMemoryChange) => Promise<void>
  onClose: () => void
}) => {
  const { state } = useOrbitActions()
  const toasts = useKumoToastManager()
  const [text, setText] = useState(draft.fact)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const full = draft.action === 'remember' && (state.memories?.length ?? 0) >= ORBIT_MEMORY_LIMIT
  const removing = draft.action === 'forget'
  const fact = text.trim()
  const long = fact.length > ORBIT_MEMORY_LENGTH
  const disabled = saving || full || (!removing && (!fact || long))
  const save = async () => {
    if (disabled) return
    setSaving(true)
    setError('')
    try {
      await onSave(draft.action === 'forget' ? { action: 'forget', revision: draft.revision } : { ...draft, fact })
      toasts.add({ variant: 'success', title: removing ? 'Memory forgotten' : 'Memory saved' })
      onClose()
    } catch (err) {
      setSaving(false)
      setError(rpcFailureDescription(err) ?? 'Could not update memory. Please try again.')
    }
  }
  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !saving) onClose() }}>
      <Dialog size="lg" className="responsive-dialog max-h-[90dvh] overflow-auto p-6">
        <Dialog.Title className="text-lg font-semibold">
          {full ? 'Memory is full' : removing ? 'Forget this memory?' : draft.action === 'edit' ? 'Edit memory' : 'Remember this'}
        </Dialog.Title>
        <Dialog.Description className="mb-5 mt-1 break-words text-sm text-kumo-subtle">
          {full ? `You have saved all ${ORBIT_MEMORY_LIMIT} memories. Open Memory and forget one to make room.`
            : removing ? 'Orbit will stop including this fact in future prompts. Your original conversation stays in your history.'
              : `${state.settings.name} will use this exact fact across your private Orbit conversations and daily briefs, starting with the next turn.`}
        </Dialog.Description>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void save() }}>
          {removing && <p className="break-words rounded-xl bg-kumo-tint p-4 text-sm">{draft.fact}</p>}
          {!removing && !full && (
            <InputArea label="Fact to remember" value={text} rows={4} disabled={saving}
              description={`${fact.length} / ${ORBIT_MEMORY_LENGTH} characters`}
              error={long ? 'Shorten this to a single fact before saving.' : undefined}
              onChange={event => setText(event.target.value.replace(/[\r\n\t\u2028\u2029]+/g, ' '))} />
          )}
          {error && <p role="alert" className="text-sm text-kumo-danger">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" disabled={saving} onClick={onClose}>{full ? 'Close' : 'Cancel'}</Button>
            {!full && <Button type="submit" loading={saving} disabled={disabled} variant={removing ? 'destructive' : 'primary'}>
              {removing ? 'Forget memory' : draft.action === 'edit' ? 'Save changes' : 'Save memory'}
            </Button>}
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  )
}
