import { createContext, useContext } from 'react'
import type { OrbitFollowUpChange, OrbitMemoryChange, OrbitSource, OrbitState } from '@gadgets/workshop-shared/api'
import type { FollowUpDraft } from './followUps'
import type { MailSource } from './followUpMail'

export type MemoryDraft = OrbitMemoryChange & { fact: string }

export const OrbitActionContext = createContext<{
  state: OrbitState
  openMemory: (draft: MemoryDraft) => void
  openMail: (notes: MailSource) => void
  edit: (draft: FollowUpDraft) => void
  view: (source: OrbitSource) => void
  change: (input: OrbitFollowUpChange) => Promise<void>
} | null>(null)

export const useOrbitActions = () => {
  const value = useContext(OrbitActionContext)
  if (!value) throw new Error('Message actions require an Orbit workspace')
  return value
}
