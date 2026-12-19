import { useEffect, useEffectEvent, useState } from 'react'
import { RpcTarget, type RpcStub } from 'capnweb'
import type { Overseer, WorkpieceId, WorkpieceSummary, WorkpiecesSubscriber } from '@gadgets/workshop-shared/api'

// Receives the workspace's workpiece list (see Overseer.subscribeToWorkpieces()). Entries
// received before ready() are buffered so a (re)subscription replaces the list atomically instead
// of flashing a partially-populated one.
class WorkpiecesSubscriberImpl extends RpcTarget implements WorkpiecesSubscriber {
  private buffer: Map<WorkpieceId, WorkpieceSummary> | null = new Map()
  private cancelled = false

  constructor(
    private onUpdate: (
      update: (prev: Map<WorkpieceId, WorkpieceSummary>) => Map<WorkpieceId, WorkpieceSummary>,
    ) => void,
    private onReady: (initial: Map<WorkpieceId, WorkpieceSummary>) => void,
  ) {
    super()
  }

  entry(summary: WorkpieceSummary) {
    if (this.cancelled) return
    if (this.buffer) {
      this.buffer.set(summary.id, summary)
      return
    }
    this.onUpdate(prev => new Map(prev).set(summary.id, summary))
  }

  removed(id: WorkpieceId) {
    if (this.cancelled) return
    if (this.buffer) {
      this.buffer.delete(id)
      return
    }
    this.onUpdate(prev => {
      const next = new Map(prev)
      next.delete(id)
      return next
    })
  }

  ready() {
    if (this.cancelled) return
    const initial = this.buffer ?? new Map<WorkpieceId, WorkpieceSummary>()
    this.buffer = null
    this.onReady(initial)
  }

  // local call
  cancel() {
    this.cancelled = true
  }
}

export const useWorkpieces = (
  id: string | undefined, overseer?: RpcStub<Overseer>, onReady?: (listedBy: RpcStub<Overseer>) => void,
) => {
  const ready = useEffectEvent((listedBy: RpcStub<Overseer>) => onReady?.(listedBy))
  const [workspace, setWorkspace] = useState(id)
  const [workpieces, setWorkpieces] = useState<Map<WorkpieceId, WorkpieceSummary>>(new Map())
  const [workpiecesReady, setWorkpiecesReady] = useState(false)
  if (workspace !== id) {
    setWorkspace(id)
    setWorkpieces(new Map())
    setWorkpiecesReady(false)
  }
  useEffect(() => {
    if (!overseer) return
    let sub: RpcStub<{}> | null = null
    let cancelled = false
    const subscriber = new WorkpiecesSubscriberImpl(
      update => setWorkpieces(update),
      initial => {
        setWorkpieces(initial)
        setWorkpiecesReady(true)
        ready(overseer)
      },
    )
    overseer
      .subscribeToWorkpieces(subscriber)
      .then(s => {
        if (cancelled) { s[Symbol.dispose](); return }
        sub = s
      })
      .catch(err => console.error('Failed to subscribe to workpieces:', err))
    return () => {
      cancelled = true
      subscriber.cancel()
      sub?.[Symbol.dispose]()
    }
  }, [overseer])

  return { workpieces, workpiecesReady }
}
