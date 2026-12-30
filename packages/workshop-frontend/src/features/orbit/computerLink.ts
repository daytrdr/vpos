import type { RpcStub } from 'capnweb'
import type {
  OrbitComputer, OrbitComputerChange, OrbitComputerFrame, OrbitComputerInput, OrbitComputerStep,
} from '@gadgets/workshop-shared/api'

export type ComputerFrame = OrbitComputerFrame

/** One session on the paired computer, which holds the desktop until it is closed. */
export type ComputerLink = {
  /** Can open applications and pages, and create notes. */
  workspaceActions: boolean
  /** Can look up public pages with terms from the owner's request. */
  publicResearch: boolean
  close: () => Promise<void>
  active: () => Promise<void>
  preview?: () => Promise<string>
  /** The owner's own use of the desktop, on a computer that supports it. */
  control?: {
    /** What changed since the last call, or null after a moment without a change. */
    watch: () => Promise<OrbitComputerChange | null>
    input: (events: OrbitComputerInput[]) => Promise<void>
  }
  capture: () => Promise<ComputerFrame>
  /** Null when the screen had changed, so that nothing was applied. */
  apply: (frame: string, step: OrbitComputerStep, guided?: boolean) =>
    Promise<{ receipt?: string; declined?: string } | null>
}

/** Start a session. The caller keeps `computer` until the link is closed. */
export const openComputer = async (computer: RpcStub<OrbitComputer>): Promise<ComputerLink> => {
  const { workspaceActions, takeControl } = await computer.open()
  let closed = false
  const live = async <T>(call: () => Promise<T>) => {
    if (closed) throw new Error('Disconnected')
    const result = await call()
    if (closed) throw new Error('Disconnected')
    return result
  }
  return {
    workspaceActions,
    publicResearch: workspaceActions,
    async close() {
      if (closed) return
      closed = true
      await computer.close().catch(() => {})
    },
    active: () => live(async () => { await computer.check() }),
    preview: () => live(async () => computer.preview()),
    ...(takeControl && { control: {
      watch: () => live(async () => computer.watch()),
      input: events => live(async () => computer.input(events)),
    } }),
    capture: () => live(async () => computer.capture()),
    apply: (frame, step, guided = false) => live(async () => {
      const result = await computer.apply(frame, step, guided)
      if (result.status === 'applied') return { receipt: result.receipt }
      if (result.status === 'stale') return null
      return { declined: result.status === 'unverified' ? 'CHECK_FILES' : 'REJECTED' }
    }),
  }
}
