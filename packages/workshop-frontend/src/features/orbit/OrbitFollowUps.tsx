import { useState, type ReactNode } from 'react'
import type { RpcStub } from 'capnweb'
import type { OrbitSource, OrbitState, Overseer } from '@gadgets/workshop-shared/api'
import { FollowUpContext } from './followUpContext'
import type { FollowUpDraft } from './followUps'
import { FollowUpEditor } from './FollowUpEditor'
import { OrbitSourceDialog } from './OrbitSourceDialog'

export const OrbitFollowUps = ({ state, overseer, onOpen, children }: {
  state: OrbitState
  overseer: RpcStub<Overseer>
  onOpen: (id: number) => void
  children: ReactNode
}) => {
  const [draft, edit] = useState<FollowUpDraft>()
  const [source, view] = useState<OrbitSource>()
  return (
    <FollowUpContext.Provider value={{ state, edit, view, change: input => overseer.updateOrbitFollowUp(input) }}>
      {children}
      {draft && <FollowUpEditor draft={draft} onClose={() => edit(undefined)} />}
      {source && <OrbitSourceDialog source={source} overseer={overseer}
        onOpen={() => { view(undefined); onOpen(source.chatId) }} onClose={() => view(undefined)} />}
    </FollowUpContext.Provider>
  )
}
