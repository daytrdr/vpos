import { useEffect, useState, type ReactNode } from 'react'
import type { ComputerTask, TaskState } from './computerTask'

export const ComputerScreen = ({ state, runner, children }: { state: TaskState; runner: ComputerTask; children?: ReactNode }) => {
  const [live, setLive] = useState<{ id: string; jpeg: string }>()
  const lost = state.phase === 'lost'
  const preview = runner.link.preview
  useEffect(() => {
    const id = state.frame?.id
    if (!id || children || !preview || state.proposal || lost) return
    let disposed = false
    let tick: number
    const poll = async () => {
      if (!document.hidden) {
        try {
          const jpeg = await preview()
          if (!disposed) setLive({ id, jpeg })
        } catch {
          if (!disposed) runner.close()
          return
        }
      }
      if (!disposed) tick = window.setTimeout(poll, 1600)
    }
    tick = window.setTimeout(poll, 1000)
    return () => { disposed = true; clearTimeout(tick) }
  }, [children, preview, runner, state.proposal, state.frame?.id, lost])
  const { frame, proposal } = state
  return (
    <div className="relative flex h-full min-h-0 w-full items-center justify-center overflow-hidden bg-kumo-recessed">
      {children}
      {frame && (!children || proposal) && (
        <div className="absolute inset-0 flex items-center justify-center bg-kumo-recessed"
          onPointerDown={proposal && children ? () => runner.pause('You took over. Resume when ready.') : undefined}>
          <div className="relative aspect-[8/5] max-h-full w-full max-w-full" style={{ width: 'min(100%, 160cqh)' }}>
            <img alt="Linux desktop for this step" src={'data:image/jpeg;base64,' + (!proposal && live?.id === frame.id ? live.jpeg : frame.jpeg)} className="block size-full" />
            {proposal && 'x' in proposal && <span role="img" aria-label="Proposed target"
              className="pointer-events-none absolute size-8 -translate-1/2 rounded-full border-2 border-kumo-danger ring-2 ring-kumo-base shadow-md"
              style={{ left: proposal.x / 14.4 + '%', top: proposal.y / 9 + '%' }} />}
          </div>
        </div>
      )}
      {!frame && !children && <span role="status" className="text-kumo-subtle">Opening desktop…</span>}
    </div>
  )
}
