import { useState, type ReactNode } from 'react'
import type { RpcStub } from 'capnweb'
import type { OrbitSource, OrbitState, Overseer } from '@gadgets/workshop-shared/api'
import { OrbitActionContext, type MemoryDraft } from './orbitActionContext'
import { MemoryDialog } from './MemoryDialog'
import { OrbitMailDialog } from './OrbitMailDialog'
import type { MailSource } from './followUpMail'
import type { FollowUpDraft } from './followUps'
import { FollowUpEditor } from './FollowUpEditor'
import { OrbitSourceDialog } from './OrbitSourceDialog'

export const OrbitActions = ({ state, overseer, onOpen, children }: {
  state: OrbitState
  overseer: RpcStub<Overseer>
  onOpen: (id: number) => void
  children: ReactNode
}) => {
  const [draft, edit] = useState<FollowUpDraft>()
  const [memory, openMemory] = useState<MemoryDraft>()
  const [mail, openMail] = useState<MailSource>()
  const [source, view] = useState<OrbitSource>()
  return (
    <OrbitActionContext.Provider value={{ state, edit, view, openMemory, openMail, change: input => overseer.updateOrbitFollowUp(input) }}>
      {children}
      {mail && <OrbitMailDialog notes={mail} overseer={overseer} onClose={() => openMail(undefined)} />}
      {memory && <MemoryDialog draft={memory} onClose={() => openMemory(undefined)}
        onSave={input => overseer.updateOrbitMemory(input)} />}
      {draft && <FollowUpEditor draft={draft} onClose={() => edit(undefined)} />}
      {source && <OrbitSourceDialog source={source} overseer={overseer}
        onOpen={() => { view(undefined); onOpen(source.chatId) }} onClose={() => view(undefined)} />}
    </OrbitActionContext.Provider>
  )
}
