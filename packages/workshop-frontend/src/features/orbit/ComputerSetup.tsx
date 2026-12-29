import type { ReactNode } from 'react'
import { Button, ClipboardText } from '@cloudflare/kumo'
import { Desktop, PlugsConnected } from '@phosphor-icons/react'
import type { ComputerStatus } from './OrbitLiveComputer'

/** What the owner sees while no session is open: pair a computer, wait for it, or connect. */
export const ComputerSetup = ({
  name, status, busy, notice, address, unavailable, onConnect, onPair, onUnpair, children,
}: {
  name: string
  status?: ComputerStatus
  busy: boolean
  notice: string
  /** The single-use address to pair with, once the owner has asked for one. */
  address: string
  /** Orbit has no model to run tasks with. */
  unavailable: boolean
  onConnect: () => void
  onPair: () => void
  onUnpair: () => void
  children: ReactNode
}) => {
  const heading = !status ? 'Checking your computer…'
    : address ? 'Pair this computer'
      : status.online ? 'Your computer is ready'
        : status.paired ? 'Your computer is offline' : 'Connect a Linux computer'
  return (
    <section aria-label={name + '’s connected computer'} className="flex h-full min-h-0 flex-col overflow-auto rounded-2xl border border-kumo-line bg-kumo-base text-sm">
      <div className="flex items-center justify-between border-b border-kumo-line px-3 py-2">
        <strong className="truncate">{name}’s computer</strong>
        {children}
      </div>
      <div className="m-auto flex w-full max-w-md flex-col gap-4 p-5">
        {status?.online ? <Desktop size={32} weight="duotone" className="text-kumo-brand" /> : <PlugsConnected size={32} className="text-kumo-brand" />}
        <h3 role="status" className="text-lg font-semibold">{heading}</h3>
        {status && address && <>
          <p className="leading-6 text-kumo-subtle">Run this once on the Orbit Computer. It works for one hour, and only once. Anyone who uses it first becomes your computer, so keep it private.</p>
          <ClipboardText size="sm" text={`sudo orbit-pair '${address}'`} />
          <p className="text-kumo-subtle">Waiting for the computer to connect…</p>
        </>}
        {status && !address && <>
          <p className="leading-6 text-kumo-subtle">
            {status.online ? 'Orbit connects to it directly. Close anything private on its desktop first.'
              : status.paired ? 'It connects by itself when it is running and has internet access.'
                : 'Pair an Orbit Computer once. After that it connects to Orbit by itself, with nothing to run on this device.'}
          </p>
          <div className="flex flex-wrap gap-2">
            {status.online && <Button variant="primary" loading={busy} disabled={busy || unavailable} onClick={onConnect}>Connect</Button>}
            {!status.online && <Button variant={status.paired ? 'outline' : 'primary'} loading={busy} disabled={busy} onClick={onPair}>
              {status.paired ? 'Pair another computer' : 'Pair a computer'}
            </Button>}
            {status.paired && <Button variant="ghost" disabled={busy} onClick={onUnpair}>Unpair</Button>}
          </div>
        </>}
        {unavailable && <p role="status">Orbit has no model available. See Orbit settings.</p>}
        <span className="text-xs leading-5 text-kumo-subtle">You can see the desktop here. Only running a task shares screens with your model.</span>
        {notice && <p role="status" className="rounded-lg bg-kumo-tint p-3">{notice}</p>}
      </div>
    </section>
  )
}
