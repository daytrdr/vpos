import { useEffect, useState } from 'react'
import { Button, Dialog } from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import type { OrbitSource, Overseer } from '@gadgets/workshop-shared/api'
import { rpcFailureDescription } from '../../rpcErrors'

export const OrbitSourceDialog = ({ source, overseer, onOpen, onClose }: {
  source: OrbitSource
  overseer: RpcStub<Overseer>
  onOpen: () => void
  onClose: () => void
}) => {
  const [message, setMessage] = useState<string>()
  const [status, setStatus] = useState('Loading message…')
  useEffect(() => {
    let closed = false
    overseer.getChatMessage(source.chatId, source.sequence).then(row => {
      if (closed) return
      if (row?.type === 'message' && row.author.type === 'user') {
        setStatus(row.timestamp.toLocaleString())
        setMessage(row.message)
      } else setStatus('This message is no longer available.')
    }, error => { if (!closed) setStatus(rpcFailureDescription(error) ?? 'Could not load this message.') })
    return () => { closed = true }
  }, [overseer, source])
  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose() }}>
      <Dialog size="lg" className="responsive-dialog max-h-[90dvh] space-y-4 overflow-auto p-6">
        <Dialog.Title className="text-base font-semibold">Original message</Dialog.Title>
        <Dialog.Description className="text-xs text-kumo-subtle">{status}</Dialog.Description>
        {message && <blockquote className="whitespace-pre-wrap break-words rounded-xl bg-kumo-tint p-4 text-sm">{message}</blockquote>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          {message && <Button variant="primary" onClick={onOpen}>Open conversation</Button>}
        </div>
      </Dialog>
    </Dialog.Root>
  )
}
