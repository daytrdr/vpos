import { createContext, useContext } from 'react'
import type { OrbitFollowUpChange, OrbitSource, OrbitState } from '@gadgets/workshop-shared/api'
import type { FollowUpDraft } from './followUps'

export const FollowUpContext = createContext<{
  state: OrbitState
  edit: (draft: FollowUpDraft) => void
  view: (source: OrbitSource) => void
  change: (input: OrbitFollowUpChange) => Promise<void>
} | null>(null)

export const useFollowUps = () => {
  const value = useContext(FollowUpContext)
  if (!value) throw new Error('Follow-up controls require an Orbit workspace')
  return value
}
