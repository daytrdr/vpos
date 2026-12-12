import { useEffect, useRef, useState } from 'react'
import { Button, Input } from '@cloudflare/kumo'
import { ArrowClockwise, ArrowSquareOut, Crosshair, Desktop, LinkBreak, PlugsConnected } from '@phosphor-icons/react'
import type { OrbitComputerRequest, OrbitComputerStep } from '@gadgets/workshop-shared/api'
import { pairComputer, viewerUrl, type ComputerFrame, type ComputerLink } from './computerLink'

export type ComputerControl = {
  modelId: string | null
  suggest: (request: OrbitComputerRequest) => Promise<OrbitComputerStep>
}

const describe = (step: OrbitComputerStep) => {
  if ('text' in step) return 'Type “' + step.text + '”'
  if ('key' in step) return 'Press ' + step.key
  if ('x' in step) {
    const label = { click: 'Click', doubleClick: 'Double-click', scrollUp: 'Scroll up', scrollDown: 'Scroll down' }
    return label[step.action] + ' at ' + step.x + ', ' + step.y
  }
  return step.action === 'done' ? 'Task complete' : 'Your help is needed'
}

export const OrbitLiveComputer = ({ name, control, onBack }: {
  name: string
  control: ComputerControl
  onBack: () => void
}) => {
  const [code, setCode] = useState('')
  const [task, setTask] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [frame, setFrame] = useState<ComputerFrame>()
  const [proposal, setProposal] = useState<OrbitComputerStep>()
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const link = useRef<ComputerLink | null>(null)
  const generation = useRef(0)

  const disconnect = (message: string) => {
    ++generation.current
    link.current?.close()
    link.current = null
    setTask('')
    setCode('')
    setHistory([])
    setProposal(undefined)
    setFrame(undefined)
    setBusy('')
    setNotice(message)
  }
  const lost = () => disconnect('Sharing ended. Check the viewer and use the new code from your terminal to pair again.')
  const stillSharing = async (session: ComputerLink) => {
    try {
      await session.active()
      return link.current === session
    } catch {
      if (link.current === session) lost()
      return false
    }
  }

  useEffect(() => {
    const check = () => {
      if (link.current) void stillSharing(link.current)
    }
    const timer = window.setInterval(check, 2500)
    window.addEventListener('pagehide', lost)
    return () => {
      clearInterval(timer)
      window.removeEventListener('pagehide', lost)
      ++generation.current
      link.current?.close()
      link.current = null
    }
  }, [])

  const capture = async (session: ComputerLink) => {
    setBusy('Refreshing screen…')
    try {
      const next = await session.capture()
      if (link.current !== session) return
      setFrame(next)
      setBusy('')
    } catch {
      if (link.current === session) lost()
    }
  }
  const pair = async () => {
    const attempt = ++generation.current
    if (busy || link.current) return
    setBusy('Connecting…')
    setNotice('')
    try {
      const session = await pairComputer(code)
      if (generation.current !== attempt) return session?.close()
      if (!session) {
        setBusy('')
        setNotice('Check the single-use code and allow sharing in the viewer first.')
        return
      }
      setCode('')
      link.current = session
      await capture(session)
    } catch {
      if (generation.current !== attempt) return
      setBusy('')
      setNotice('Cannot reach the local launcher. Check the terminal and allow local network access in your browser.')
    }
  }
  const ask = async () => {
    const session = link.current
    if (!session || !frame || !task.trim() || !control.modelId || busy) return
    setBusy('Reviewing this screen…')
    setNotice('')
    try {
      if (!await stillSharing(session)) return
      const step = await control.suggest({
        modelId: control.modelId, task: task.trim(), completed: history, screenshot: frame.jpeg,
      })
      if (await stillSharing(session)) setProposal(step)
    } catch {
      if (link.current === session) setNotice('No step available. Check your model and sharing, then try again.')
    } finally {
      if (link.current === session) setBusy('')
    }
  }
  const apply = async () => {
    const session = link.current
    if (!session || !frame || !proposal || busy || proposal.action === 'ask' || proposal.action === 'done') return
    setBusy('Applying one step…')
    setProposal(undefined)
    try {
      const accepted = await session.apply(frame.id, proposal)
      if (link.current !== session) return
      if (accepted) {
        setHistory([...history.slice(-11), describe(proposal)])
        await new Promise(resolve => setTimeout(resolve, 800))
      } else {
        setNotice('The screen changed. Nothing was applied. Review the new screen before asking again.')
      }
      if (link.current === session) await capture(session)
    } catch {
      if (link.current === session) disconnect('Connection lost. Check the viewer before repeating the last step.')
    }
  }

  return (
    <section aria-label={name + '’s connected computer'} className="flex h-full min-h-0 flex-col overflow-auto rounded-2xl border border-kumo-line bg-kumo-base text-sm">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-kumo-line px-3 py-2">
        <Desktop size={18} weight="duotone" />
        <strong className="min-w-0 flex-1 truncate">{name}’s computer</strong>
        {frame
          ? <Button size="sm" variant="outline" icon={LinkBreak} onClick={() => disconnect('Disconnected. Your applications are still running.')}>Disconnect</Button>
          : <Button size="sm" variant="ghost" onClick={onBack}>Back to preview</Button>}
      </div>
      {!frame ? (
        <form className="m-auto flex w-full max-w-sm flex-col gap-4 p-5" onSubmit={e => { e.preventDefault(); void pair() }}>
          <PlugsConnected size={32} className="text-kumo-brand" />
          <h3 className="text-lg font-semibold">Connect a Linux computer</h3>
          <ol className="list-decimal space-y-3 pl-5 leading-6 text-kumo-subtle">
            <li>Run <code className="break-all text-kumo-default">./connect-orbit SERVER_IP</code> in the Orbit Computer folder on this computer.</li>
            <li><a href={viewerUrl} target="_blank" rel="noreferrer" className="text-kumo-link underline">Open the viewer <ArrowSquareOut className="inline" /></a>, close private content and choose <strong>Share control</strong> for ten minutes.</li>
            <li>Keep the viewer open. Paste the single-use code from the terminal below.</li>
          </ol>
          <Input type="password" autoComplete="off" passwordManagerIgnore label="Pairing code" value={code}
            maxLength={32} required onChange={e => setCode(e.target.value)} />
          <Button type="submit" variant="primary" disabled={!!busy || !code.trim()}>Pair computer</Button>
          <span className="text-xs leading-5 text-kumo-subtle">Pairing displays a local snapshot. You decide which screens to share with the model and approve each input.</span>
        </form>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs text-kumo-subtle">
            <span className="mr-auto">Paired · Screen snapshot</span>
            <Button size="xs" variant="ghost" icon={ArrowClockwise} disabled={!!busy}
              onClick={() => { setProposal(undefined); setNotice(''); if (link.current) void capture(link.current) }}>Refresh</Button>
          </div>
          <div className="flex min-h-36 flex-1 items-center justify-center bg-kumo-tint">
            <div className="relative aspect-[8/5] max-h-full max-w-full">
              <img alt="Linux desktop for this step" src={'data:image/jpeg;base64,' + frame.jpeg} className="block size-full" />
              {proposal && 'x' in proposal && <Crosshair size={26} weight="bold" aria-label="Proposed target"
                className="absolute -translate-1/2 rounded-full bg-kumo-base text-kumo-danger shadow-sm"
                style={{ left: proposal.x / 14.4 + '%', top: proposal.y / 9 + '%' }} />}
            </div>
          </div>
          <div className="space-y-3 p-4">
            {proposal ? (
              <>
                <p className="rounded-lg bg-kumo-tint p-3 font-medium whitespace-pre-wrap break-words"><bdi>{describe(proposal)}</bdi></p>
                <p className="break-words text-kumo-subtle">{proposal.reason}</p>
                <div className="flex flex-wrap gap-2">
                  {proposal.action !== 'done' && proposal.action !== 'ask' &&
                    <Button variant="primary" disabled={!!busy} onClick={() => void apply()}>Apply once</Button>}
                  <Button onClick={() => setProposal(undefined)}>{proposal.action === 'done' || proposal.action === 'ask' ? 'Back to task' : 'Dismiss'}</Button>
                </div>
              </>
            ) : (
              <>
                {history.length > 0 && <p className="truncate text-xs text-kumo-subtle">Last input · {history.at(-1)}</p>}
                <Input label="Computer task" placeholder="Open Notes and write a weekend packing list" maxLength={1000}
                  disabled={!!busy} value={task} onChange={e => { setTask(e.target.value); setHistory([]) }} />
                <p className="text-xs leading-5 text-kumo-subtle">
                  Each request sends this snapshot, the task and recent approved inputs to your Opus 5.5 profile. Provider charges and retention may apply. Review each step before applying it.
                </p>
                {!control.modelId && <p role="status">Choose an Opus 5.5 profile in Orbit settings first.</p>}
                <Button variant="primary" disabled={!!busy || !task.trim() || !control.modelId}
                  onClick={() => void ask()}>Send screen for next step</Button>
              </>
            )}
            <p className="text-xs text-kumo-subtle">Use Take control in the original viewer tab to end sharing at any time.</p>
          </div>
        </>
      )}
      {(!!busy || !!notice) && <p role="status" className="bg-kumo-tint px-4 py-3 text-xs">{busy || notice}</p>}
    </section>
  )
}
