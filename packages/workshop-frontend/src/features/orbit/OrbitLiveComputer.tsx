import { useEffect, useRef, useState } from 'react'
import { Button, Input } from '@cloudflare/kumo'
import { ArrowSquareOut, PlugsConnected } from '@phosphor-icons/react'
import { pairComputer, viewerUrl } from './computerLink'
import { ComputerTask, type ComputerControl } from './computerTask'
import { ComputerSession } from './ComputerSession'

export type { ComputerControl } from './computerTask'

export const OrbitLiveComputer = ({ name, control, onBack }: {
  name: string
  control: ComputerControl
  onBack: () => void
}) => {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [runner, setRunner] = useState<ComputerTask>()
  const generation = useRef(0)

  useEffect(() => {
    const end = () => {
      ++generation.current
      runner?.close()
    }
    const unsubscribe = runner?.subscribe(() => {
      const state = runner.getSnapshot()
      if (state.phase === 'lost') {
        setNotice(state.message)
        setRunner(undefined)
      }
    })
    const timer = window.setInterval(() => {
      if (runner) void runner.link.active().catch(() => runner.close())
    }, 2500)
    window.addEventListener('pagehide', end)
    return () => {
      unsubscribe?.()
      window.removeEventListener('pagehide', end)
      window.clearInterval(timer)
      end()
    }
  }, [runner])

  const pair = async () => {
    if (!code.trim() || !control.modelId || busy) return
    const attempt = ++generation.current
    setBusy(true)
    setNotice('')
    try {
      const session = await pairComputer(code)
      if (attempt !== generation.current) return session?.close()
      if (!session) {
        setNotice('Check the latest single-use code and allow sharing in the viewer first.')
        return
      }
      setCode('')
      const next = new ComputerTask(session, control)
      await next.refresh()
      if (attempt !== generation.current) return next.close()
      if (next.getSnapshot().phase === 'lost') setNotice('Sharing ended. Start a new share and use the latest code.')
      else setRunner(next)
    } catch {
      setNotice('Cannot reach the launcher. Use Chrome on the Mac running the launcher. In Site settings allow loopback or local network access, then try again.')
    } finally {
      setBusy(false)
    }
  }

  if (runner) return <ComputerSession name={name} runner={runner}
    onDisconnect={() => runner.close('Disconnected. Your applications are still running.')} />
  return (
    <section aria-label={name + '’s connected computer'} className="flex h-full min-h-0 flex-col overflow-auto rounded-2xl border border-kumo-line bg-kumo-base text-sm">
      <div className="flex items-center justify-between border-b border-kumo-line px-3 py-2">
        <strong className="truncate">{name}’s computer</strong>
        <Button size="sm" variant="ghost" onClick={onBack}>Back to preview</Button>
      </div>
      <form className="m-auto flex w-full max-w-sm flex-col gap-4 p-5" onSubmit={e => { e.preventDefault(); void pair() }}>
        <PlugsConnected size={32} className="text-kumo-brand" />
        <h3 className="text-lg font-semibold">Connect a Linux computer</h3>
        <ol className="list-decimal space-y-3 pl-5 leading-6 text-kumo-subtle">
          <li>Run <code className="break-all text-kumo-default">./connect-orbit SERVER_IP</code> in the Orbit Computer folder on this computer.</li>
          <li><a href={viewerUrl} target="_blank" rel="noreferrer" className="text-kumo-link underline">Open the viewer <ArrowSquareOut className="inline" /></a>, close private content and choose <strong>Share control</strong> for ten minutes.</li>
          <li>Keep the viewer open. Use Chrome for Orbit and enter the single-use code from Terminal.</li>
        </ol>
        <Input type="password" autoComplete="off" passwordManagerIgnore label="Pairing code" value={code}
          maxLength={32} required onChange={e => setCode(e.target.value)} />
        <Button type="submit" variant="primary" loading={busy} disabled={busy || !control.modelId || !code.trim()}>Pair computer</Button>
        {!control.modelId && <p role="status">Choose an Opus 5.5 profile in Orbit settings first.</p>}
        <span className="text-xs leading-5 text-kumo-subtle">Pairing stays local. Only running a task shares screens with your model.</span>
        {notice && <p role="status" className="rounded-lg bg-kumo-tint p-3">{notice}</p>}
      </form>
    </section>
  )
}
