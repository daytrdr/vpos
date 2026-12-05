import { useRef, useState, type FormEvent } from 'react'
import { Button, Dialog, InputArea, useKumoToastManager } from '@cloudflare/kumo'
import { MAX_ADMIN_ACCESS_REASON_LENGTH, type AdminUserRecord } from '@gadgets/workshop-shared/api'
import { logRpcFailure, rpcFailureDescription } from '../../rpcErrors'

/** What an admin can do to a user's account from the Users tab. */
export type UserAction = 'signOut' | 'block' | 'unblock'

/** An action an admin chose, and the user it is for. */
export type UserActionTarget = { action: UserAction; user: AdminUserRecord }

type ActionCopy = {
  title: (name: string) => string
  description: string
  confirm: string
  variant: 'primary' | 'destructive'
  done: (name: string) => string
  failed: (name: string) => string
}

const ACTIONS: Record<UserAction, ActionCopy> = {
  signOut: {
    title: (name) => `Sign ${name} out everywhere?`,
    description: 'Ends every session of this account, in browsers and apps, and closes its open ' +
      'connections. They can sign in again.',
    confirm: 'Sign out everywhere',
    variant: 'primary',
    done: (name) => `${name} is signed out everywhere`,
    failed: (name) => `Couldn’t sign ${name} out`,
  },
  block: {
    title: (name) => `Block ${name}?`,
    description: 'Signs this account out everywhere and refuses every sign-in until it is unblocked. ' +
      'Scheduled tasks and running agents of the account carry on.',
    confirm: 'Block',
    variant: 'destructive',
    done: (name) => `${name} is blocked`,
    failed: (name) => `Couldn’t block ${name}`,
  },
  unblock: {
    title: (name) => `Unblock ${name}?`,
    description: 'Lets this account sign in again. Sessions that were ended stay ended.',
    confirm: 'Unblock',
    variant: 'primary',
    done: (name) => `${name} is unblocked`,
    failed: (name) => `Couldn’t unblock ${name}`,
  },
}

/** What the Users tab calls a user: their display name, or their id when they have none. */
export const userName = (user: AdminUserRecord) => user.name || user.id

/**
 * Confirms an action on a user's account, asking for the reason the admin audit log records with
 * it. Confirming sends the trimmed reason to `onConfirm`; once that resolves, a toast says it is
 * done and the dialog closes. Should it reject, the dialog stays open and shows the server's
 * account of the failure.
 */
export const UserActionDialog = ({ target: { action, user }, onConfirm, onClose }: {
  target: UserActionTarget
  /** Takes the action. Rejects when it failed. */
  onConfirm: (reason: string) => Promise<void>
  onClose: () => void
}) => {
  const toasts = useKumoToastManager()
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const reasonField = useRef<HTMLTextAreaElement>(null)
  const copy = ACTIONS[action]
  const name = userName(user)
  const trimmed = reason.trim()
  const tooLong = trimmed.length > MAX_ADMIN_ACCESS_REASON_LENGTH
  const ready = trimmed !== '' && !tooLong

  const confirm = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready || submitting) return
    setSubmitting(true)
    setFailure(null)
    try {
      await onConfirm(trimmed)
    } catch (err) {
      logRpcFailure(`${copy.failed(name)}:`, err)
      setFailure(rpcFailureDescription(err) ?? 'Something went wrong. Try again.')
      setSubmitting(false)
      reasonField.current?.focus()
      return
    }
    toasts.add({ title: copy.done(name), variant: 'success' })
    onClose()
  }

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !submitting) onClose() }}>
      <Dialog size="lg" className="p-6">
        <form noValidate onSubmit={confirm} className="space-y-4">
          <div className="min-w-0">
            <Dialog.Title className="text-lg font-semibold text-kumo-strong break-words">
              {copy.title(name)}
            </Dialog.Title>
            <p className="mt-0.5 font-mono text-xs text-kumo-subtle break-all">{user.id}</p>
          </div>
          <Dialog.Description className="text-sm text-kumo-default">{copy.description}</Dialog.Description>
          <InputArea
            ref={reasonField}
            label="Reason"
            description="Required. The admin audit log records it with this action."
            value={reason}
            onValueChange={setReason}
            rows={3}
            readOnly={submitting}
            error={tooLong
              ? `Shorten the reason to ${MAX_ADMIN_ACCESS_REASON_LENGTH} characters (it has ${trimmed.length}).`
              : undefined}
          />
          {failure !== null && (
            <div role="alert" className="text-sm">
              <p className="font-medium text-kumo-danger">{copy.failed(name)}</p>
              <p className="mt-0.5 text-kumo-default break-words">{failure}</p>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" disabled={submitting} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant={copy.variant} loading={submitting} disabled={!ready}>
              {copy.confirm}
            </Button>
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  )
}
