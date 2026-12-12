import { useState } from 'react'
import { Button } from '@cloudflare/kumo'
import { EnvelopeSimple } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { OrbitState, Overseer } from '@gadgets/workshop-shared/api'
import { rpcFailureDescription } from '../../rpcErrors'

export const OrbitDraftMailbox = ({ mailbox, overseer }: {
  mailbox: OrbitState['draftMailbox']
  overseer: RpcStub<Overseer>
}) => {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const remove = async () => {
    setBusy(true)
    setError('')
    try {
      await overseer.setOrbitDraftMailbox(null)
    } catch (err) {
      setError(rpcFailureDescription(err) ?? 'Could not remove the mailbox. Please retry.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="flex items-start gap-3 rounded-xl border border-kumo-line p-4">
      <EnvelopeSimple className="shrink-0 text-kumo-brand" weight="duotone" size={22} />
      <div className="min-w-0 flex-1 space-y-1">
        <h3 className="font-medium">Email follow-ups</h3>
        {mailbox && <p className="break-words text-xs font-medium">{mailbox.title} · Drafts only</p>}
        <p className="text-xs leading-relaxed text-kumo-subtle">
          Choose <strong>Draft email</strong> below your meeting notes in chat. Review the wording
          and approve the save. Sending happens in Gmail.
        </p>
        {mailbox && <p className="text-xs text-kumo-subtle">Turning this off keeps your Google account connected.</p>}
        {error && <p role="alert" className="text-xs text-kumo-danger">{error}</p>}
      </div>
      {mailbox && <Button size="sm" variant="ghost" aria-label="Turn off Gmail drafts" disabled={busy} onClick={() => void remove()}>Turn off</Button>}
    </section>
  )
}
