import { useEffect, useState } from 'react'
import { Button, Dialog, Input, InputArea } from '@cloudflare/kumo'
import { ArrowUpRight, CheckCircle, EnvelopeSimple, NotePencil } from '@phosphor-icons/react'
import { Link } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import type { Overseer } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import { useGatekeeperVendors } from '../../useGatekeeperVendors'
import GatekeeperModal from '../../GatekeeperModal'
import { useOrbitActions } from './orbitActionContext'
import { checkDraft, composeFollowUp, parseRecipients, reviewItems, type MailReview, type MailSource } from './followUpMail'

export const OrbitMailDialog = ({ notes, overseer, onClose }: {
  notes: MailSource
  overseer: RpcStub<Overseer>
  onClose: () => void
}) => {
  const { state, view } = useOrbitActions()
  const mailbox = state.draftMailbox
  const id = mailbox?.id
  const { authenticatedApi } = useAuthenticatedApi()
  const vendors = useGatekeeperVendors(authenticatedApi)
  const available = vendors.some(v => v.id === 'google' && !v.unavailable &&
    v.supportedResources.some(r => r.id === 'gmail-drafts' && r.connectable !== false))
  const [choosing, choose] = useState(false)
  const [editing, edit] = useState(() => ({ ...composeFollowUp(notes.text), to: '' }))
  const [review, setReview] = useState<MailReview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const pending = review?.state === 'pending' ? review : undefined
  const saved = review?.state === 'saved' ? review : undefined
  const missing = review?.state === 'missing'
  const checking = id !== undefined && !review && !error
  const locked = !!pending || busy || checking || review?.state === 'uncertain'
  const fields = pending ? { ...pending.mail, to: pending.mail.to.join(', ') } : editing
  const to = parseRecipients(fields.to)
  const items = reviewItems(fields.text)
  const invalid = !to || !fields.subject.trim() || fields.subject.length > 240 ||
    !fields.text.trim() || fields.text.length > 12000

  useEffect(() => {
    let stale = false
    setReview(undefined)
    setError('')
    if (id === undefined) return
    void checkDraft(overseer, id, notes.source).then(
      status => { if (!stale) setReview(status) },
      () => { if (!stale) setError('Check the Gmail connection, then retry. Your preview is still here.') },
    )
    return () => { stale = true }
  }, [id, overseer, notes.source, attempt])

  const decide = async (operation: 'prepare' | 'approve' | 'reject') => {
    if (busy || id === undefined || (operation === 'prepare' && (!to || invalid))) return
    setBusy(true)
    setError('')
    try {
      if (pending && operation === 'reject') {
        await overseer.rejectAction(pending.actionId)
        edit(fields)
      } else if (pending && operation === 'approve') {
        await overseer.approveAction(pending.actionId)
      }
      const mail = operation === 'prepare' && to ? { ...editing, to } : undefined
      setReview(await checkDraft(overseer, id, notes.source, mail))
    } catch {
      // A lost approval reply can still mean success. Refresh the same source, never enqueue again.
      try {
        const current = await checkDraft(overseer, id, notes.source)
        setReview(current)
        if (current.state === 'pending' && operation !== 'prepare') {
          setError('Gmail has not confirmed the save. Retry this request or check Gmail Drafts.')
        } else if (current.state === 'empty') {
          setError('Check the draft fields and finish any pending Gmail review in your workspace.')
        }
      } catch {
        setError('Could not verify this draft. Reconnect the original Gmail account, then retry here.')
      }
    } finally {
      setBusy(false)
    }
  }

  return <>
    <Dialog.Root open={!choosing} onOpenChange={open => { if (!open && !busy && !choosing) onClose() }}>
      <Dialog size="xl" className="responsive-dialog max-h-[90dvh] space-y-4 overflow-auto p-5 sm:p-6">
        <div className="flex items-start gap-3">
          <span className="rounded-xl bg-kumo-tint p-2.5 text-kumo-brand">
            {saved ? <CheckCircle size={24} weight="fill" /> : <EnvelopeSimple size={24} weight="duotone" />}
          </span>
          <div className="min-w-0">
            <Dialog.Title className="text-lg font-semibold">
              {missing ? 'Draft no longer available' : saved ? 'Saved in Gmail' : pending ? 'Review your draft' : 'Draft a follow-up'}
            </Dialog.Title>
            <Dialog.Description className="break-words text-sm text-kumo-subtle">
              {missing ? 'Gmail could not find this draft. It may have been sent or deleted. Orbit won’t create another copy.'
                : saved ? 'Open the draft to continue in Gmail.'
                : mailbox ? 'From ' + mailbox.title + ' · Only you can send it in Gmail.'
                  : 'Edit the preview here. Saving requires a separate Gmail connection and your approval.'}
            </Dialog.Description>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button size="sm" variant="ghost" icon={NotePencil} onClick={() => view(notes.source)}>View original notes</Button>
          {!missing && <span className="text-xs text-kumo-subtle">{checking ? 'Checking Gmail…' : saved ? 'Draft saved'
            : pending ? '2 of 2 · Approval' : '1 of 2 · Preview'}</span>}
        </div>
        {!saved && !missing && <>
          <Input label="To" value={fields.to} readOnly={locked} placeholder="dana@example.com"
            description="Separate email addresses with commas." error={fields.to && !to ? 'Check the recipient addresses.' : undefined}
            onChange={e => edit({ ...editing, to: e.target.value })} />
          <Input label="Subject" value={fields.subject} readOnly={locked} maxLength={240}
            onChange={e => edit({ ...editing, subject: e.target.value })} />
          <InputArea label="Message" rows={8} value={fields.text} readOnly={locked}
            error={fields.text.length > 12000 ? 'Shorten the draft to 12,000 characters.' : undefined}
            onChange={e => edit({ ...editing, text: e.target.value })} />
          <div className="space-y-2 rounded-xl bg-kumo-tint p-3 text-sm">
            <h3 className="font-medium">Action items to check</h3>
            {items.length ? items.map(({ item, check }, index) => (
              <p className="break-words" key={index}>{item}
                {check && <span className="block text-xs font-medium text-kumo-warning">Confirm {check}</span>}
              </p>
            )) : <p className="text-xs text-kumo-subtle">Add a bullet for each next step. Include an owner and a date.</p>}
          </div>
          {id === undefined && <p className="text-xs text-kumo-subtle">
            {available ? 'Google’s compose permission includes sending. Orbit only saves drafts.'
              : 'Ask your administrator to enable Gmail drafts. You can still edit and copy this preview.'}
          </p>}
        </>}
        {(pending?.attempted || review?.state === 'uncertain') && <p role="alert" className="text-sm text-kumo-warning">
          Gmail may already have this draft. Check Gmail Drafts before continuing. Closing this dialog will not send mail.
        </p>}
        {error && <p role="alert" className="text-sm text-kumo-danger">{error}{' '}
          <Link to="/gatekeepers" target="_blank" rel="noopener noreferrer" className="underline">Connections</Link>
        </p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={onClose}>{pending || saved || missing || review?.state === 'uncertain' ? 'Close' : 'Discard preview'}</Button>
          {saved && mailbox ? (
            <a className="flex items-center gap-1 rounded-lg bg-kumo-brand px-4 text-sm font-medium text-kumo-inverse"
              target="_blank" rel="noopener noreferrer"
              href={'https://mail.google.com/mail/?authuser=' + encodeURIComponent(mailbox.title) + '#drafts?compose=' + encodeURIComponent(saved.messageId)}>
              Open draft in Gmail <ArrowUpRight />
            </a>
          ) : pending ? <>
            <Button disabled={busy} onClick={() => void decide('reject')}>{pending.attempted ? 'Withdraw request' : 'Reject and edit'}</Button>
            <Button variant="primary" disabled={busy} loading={busy} onClick={() => void decide('approve')}>
              {pending.attempted ? 'Check save again' : 'Approve and save draft'}
            </Button>
          </> : id === undefined ? (
            available && <Button variant="primary" onClick={() => choose(true)}>Connect Gmail drafts</Button>
          ) : error || missing || review?.state === 'uncertain' ? (
            <Button disabled={busy} onClick={() => retry(n => n + 1)}>Retry check</Button>
          ) : (
            <Button variant="primary" disabled={locked || invalid} loading={busy} onClick={() => void decide('prepare')}>Review draft</Button>
          )}
        </div>
      </Dialog>
    </Dialog.Root>
    {choosing && <GatekeeperModal open ownsWorkspace getOverseer={() => overseer} onClose={() => choose(false)}
      initialVendorId="google" initialResourceTypeId="gmail-drafts" lockToInitialResource
      onCreated={async (connection, selected) => {
        await overseer.setOrbitDraftMailbox(selected)
        connection[Symbol.dispose]()
      }} />}
  </>
}
