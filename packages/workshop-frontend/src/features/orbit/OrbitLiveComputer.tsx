import { useEffect, useRef, useState } from 'react'
import type { RpcStub } from 'capnweb'
import { Button } from '@cloudflare/kumo'
import type { OrbitComputer } from '@gadgets/workshop-shared/api'
import { openComputer } from './computerLink'
import { ComputerTask, type ComputerControl } from './computerTask'
import { ComputerSession } from './ComputerSession'
import { ComputerSetup } from './ComputerSetup'

export type { ComputerControl } from './computerTask'
export type ComputerStatus = { paired: boolean; online: boolean; pairing: boolean }

/** How often the setup view asks whether the computer has connected. */
const statusInterval = 2500

export const OrbitLiveComputer = ({ name, control, onBack }: {
  name: string
  control: ComputerControl
  onBack: () => void
}) => {
  const [status, setStatus] = useState<ComputerStatus>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [address, setAddress] = useState('')
  const [runner, setRunner] = useState<ComputerTask>()
  const connection = useRef<{ computer: Promise<RpcStub<OrbitComputer>>; ended: boolean }>(undefined)
  // Opening this view is the request to connect. After a session ends, the owner asks again.
  const wanted = useRef(true)
  // The computer connected now is not the one wanted while this view's address is still unused.
  const awaited = useRef(false)
  const fresh = useRef(control)
  fresh.current = control

  const connect = async () => {
    const current = connection.current
    if (!current || busy || !control.modelId) return
    wanted.current = false
    setBusy(true)
    setNotice('')
    try {
      const link = await openComputer(await current.computer)
      const next = new ComputerTask(link, fresh.current)
      if (!current.ended) await next.refresh()
      if (current.ended) return next.close()
      if (next.getSnapshot().phase === 'lost') setNotice('The desktop did not answer. Try again in a moment.')
      else setRunner(next)
    } catch {
      if (!current.ended) setNotice('Cannot open the desktop. It may be in use in the viewer, or still starting.')
    } finally {
      if (!current.ended) setBusy(false)
    }
  }
  const connectNow = useRef(connect)
  connectNow.current = connect

  useEffect(() => {
    const current = { computer: fresh.current.computer(), ended: false }
    connection.current = current
    let timer: number
    // Disposing the stub ends any session it still holds.
    const release = () => void current.computer.then(computer => computer[Symbol.dispose](), () => {})
    const poll = async () => {
      try {
        const next = await (await current.computer).getStatus()
        if (current.ended) return
        setStatus(next)
        if (!next.pairing) {
          awaited.current = false
          setAddress('')
        }
        if (next.online && !awaited.current && wanted.current) void connectNow.current()
      } catch {
        if (current.ended) return
        // A deploy or a dropped connection breaks the stub. Ask for another.
        setStatus(undefined)
        release()
        current.computer = fresh.current.computer()
      }
      timer = window.setTimeout(poll, statusInterval)
    }
    void poll()
    return () => {
      current.ended = true
      window.clearTimeout(timer)
      release()
    }
  }, [])

  useEffect(() => {
    if (!runner) return
    const end = () => runner.close()
    const unsubscribe = runner.subscribe(() => {
      const state = runner.getSnapshot()
      if (state.phase === 'lost') {
        setNotice(state.message)
        setRunner(undefined)
      }
    })
    const timer = window.setInterval(() => void runner.link.active().catch(end), 2500)
    window.addEventListener('pagehide', end)
    return () => {
      unsubscribe()
      window.removeEventListener('pagehide', end)
      window.clearInterval(timer)
      end()
    }
  }, [runner])

  const change = async (action: (computer: RpcStub<OrbitComputer>) => Promise<void>) => {
    if (!connection.current) return
    setBusy(true)
    setNotice('')
    try {
      await action(await connection.current.computer)
    } catch {
      setNotice('Something went wrong. Try again.')
    } finally {
      setBusy(false)
    }
  }

  if (runner) return <ComputerSession name={name} runner={runner}
    onDisconnect={() => runner.close('Disconnected. Your applications are still running.')} />
  return <ComputerSetup name={name} status={status} busy={busy} notice={notice} address={address}
    unavailable={!control.modelId} onConnect={() => void connect()}
    onPair={() => void change(async computer => {
      setAddress(window.location.origin + await computer.createPairingUrl())
      wanted.current = awaited.current = true
    })}
    onUnpair={() => void change(async computer => {
      await computer.unpair()
      setAddress('')
      setStatus({ paired: false, online: false, pairing: false })
    })}>
    <Button size="sm" variant="ghost" onClick={onBack}>Back to preview</Button>
  </ComputerSetup>
}
