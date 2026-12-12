import { useEffect, useState } from 'react'
import { Button } from '@cloudflare/kumo'
import { ArrowSquareOut, Compass, Cursor, Desktop, FolderOpen, NotePencil, Play, Stop } from '@phosphor-icons/react'
import type { WorkpieceId, WorkpieceSummary } from '@gadgets/workshop-shared/api'
import { OrbitLiveComputer, type ComputerControl } from './OrbitLiveComputer'
import { DesktopWindow } from './DesktopWindow'
import { Landscape } from './Landscape'
import { DemoBrowser } from './DemoBrowser'

const apps = [
  { title: 'Browser', Icon: Compass, color: 'text-kumo-info bg-kumo-info-tint' },
  { title: 'Notes', Icon: NotePencil, color: 'text-kumo-warning bg-kumo-warning-tint' },
  { title: 'Files', Icon: FolderOpen, color: 'text-kumo-success bg-kumo-success-tint' },
] as const
type App = typeof apps[number]['title']
const sample = 'Weekend shortlist\n\n01   Cape Lookout · 2 nights\nForest walk, picnic in Tillamook, sunset on the beach.\n\n02   Lake Crescent · 3 nights\nMorning hike and an afternoon paddle.\n\nPick Cape Lookout for the shorter trip.'
const tour = [
  [23, 71, 'Opening the coastal guide'], [33, 76, 'Reading Cape Lookout'], [61, 76, 'Comparing Lake Crescent'],
  [51, 97, 'Opening Notes'], [36, 43, 'Writing the shortlist'],
] as const

export const OrbitComputer = ({ name, workpieces, onOpen, control }: {
  control?: ComputerControl
  name: string
  workpieces: WorkpieceSummary[]
  onOpen: (id: WorkpieceId) => void
}) => {
  const [connecting, setConnecting] = useState(false)
  const [time, setTime] = useState(() => new Date())
  const [stack, setStack] = useState<App[]>(['Browser'])
  const [minimized, setMinimized] = useState<App[]>([])
  const [page, setPage] = useState(0)
  const [note, setNote] = useState('')
  const [step, setStep] = useState<number>()
  const [typed, setTyped] = useState(0)
  const [sampleOpen, setSampleOpen] = useState(false)
  const playing = step !== undefined

  useEffect(() => {
    const timer = window.setInterval(() => setTime(new Date()), 15000)
    return () => clearInterval(timer)
  }, [])

  const focus = (app: App) => {
    setStack(prev => prev.at(-1) === app ? prev : [...prev.filter(a => a !== app), app])
    setMinimized(prev => prev.includes(app) ? prev.filter(a => a !== app) : prev)
  }
  const stop = () => setStep(undefined)
  const play = () => {
    setTyped(0)
    setPage(0)
    setSampleOpen(true)
    setStep(0)
    focus('Browser')
  }

  // A local walkthrough with its own sample document. It never reads or replaces the scratchpad.
  useEffect(() => {
    if (step === undefined) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const timer = window.setTimeout(() => {
      if (step === 1 || step === 2) setPage(step)
      if (step === 3) focus('Notes')
      if (step < 4) setStep(step + 1)
      else if (typed < sample.length) setTyped(reduced ? sample.length : Math.min(typed + 3, sample.length))
      else stop()
    }, step === 4 ? 70 : 1700)
    return () => clearTimeout(timer)
  }, [step, typed])

  if (connecting && control) return <OrbitLiveComputer key={control.modelId} name={name}
    control={control} onBack={() => setConnecting(false)} />

  const visible = stack.filter(app => !minimized.includes(app))
  const computerTitle = `${name}’s computer`
  return (
    <section aria-label={computerTitle} className="relative isolate flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-kumo-line bg-kumo-elevated text-xs">
      <Landscape />
      <div className="relative flex min-h-10 shrink-0 items-center gap-2 bg-kumo-base/90 px-3 backdrop-blur-lg">
        <Desktop weight="duotone" size={17} />
        <strong title={computerTitle} className="flex min-w-0 flex-1 font-semibold">
          <bdi className="truncate">{name}</bdi><span className="shrink-0">’s computer</span>
        </strong>
        <time className="shrink-0 font-medium tabular-nums">{time.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
      </div>
      <div className="relative min-h-0 flex-1" onPointerDownCapture={stop} onKeyDownCapture={stop}>
        {apps.map(({ title: app }, index) => stack.includes(app) && (
          <DesktopWindow key={app} title={app} index={index} layer={stack.indexOf(app)}
            front={visible.at(-1) === app} visible={visible.includes(app)} onFocus={() => focus(app)}
            onClose={minimize => {
              if (minimize) setMinimized(prev => [...prev, app])
              else setStack(prev => prev.filter(a => a !== app))
            }}>
            {app === 'Browser' && <DemoBrowser page={page} onPage={setPage} />}
            {app === 'Notes' && <div className="flex h-full flex-col gap-2 p-3">
              <div className="flex items-center gap-1 border-b border-kumo-line pb-2">
                <Button variant={sampleOpen ? 'ghost' : 'secondary'} size="xs" onClick={() => setSampleOpen(false)}>Scratchpad</Button>
                <Button variant={sampleOpen ? 'secondary' : 'ghost'} size="xs" onClick={() => setSampleOpen(true)}>Demo note</Button>
              </div>
              {sampleOpen
                ? <p className="overflow-auto whitespace-pre-wrap px-2 py-1 text-sm leading-6">{sample.slice(0, typed) || 'Weekend shortlist'}</p>
                : <textarea className="min-h-0 flex-1 resize-none rounded-md bg-transparent p-2 text-sm leading-6"
                    aria-label="Temporary notes" placeholder="Local to this page. Clears when you leave." value={note} onChange={e => setNote(e.target.value)} />}
            </div>}
            {app === 'Files' && <div className="space-y-3 p-4">
              <h3 className="text-sm font-semibold">Workspace files</h3>
              <p className="leading-5 text-kumo-subtle">These links open your real work in Workshop.</p>
              {workpieces.length === 0 && <p>No workspace outputs yet.</p>}
              {workpieces.map(piece => (
                <button key={piece.id} className="flex w-full items-center gap-2 rounded-lg bg-kumo-tint p-3 text-left"
                  onClick={() => onOpen(piece.id)}>
                  <FolderOpen size={18} /><span className="flex-1 truncate">{piece.title}</span><ArrowSquareOut size={16} />
                </button>
              ))}
            </div>}
          </DesktopWindow>
        ))}
        {playing && <div aria-hidden="true" className="pointer-events-none absolute z-10 flex items-center gap-1 motion-safe:transition-all motion-safe:duration-1000"
          style={{ left: tour[step][0] + '%', top: tour[step][1] + '%' }}>
          <Cursor size={22} weight="fill" className="text-kumo-brand drop-shadow-md" />
          <span className="mt-4 max-w-20 truncate rounded-lg bg-kumo-brand px-2 py-1 font-medium text-kumo-inverse">{name}</span>
        </div>}
      </div>
      <div className="relative mx-auto mb-3 flex items-center gap-2 rounded-2xl border border-kumo-line bg-kumo-base/85 p-2 shadow-lg backdrop-blur-xl">
        {apps.map(({ title, Icon, color }) => (
          <button key={title} aria-label={title} title={title} aria-pressed={visible.includes(title)}
            onClick={() => { stop(); focus(title) }}
            className={`relative grid size-10 place-items-center rounded-xl shadow-sm motion-safe:transition-transform motion-safe:hover:-translate-y-1 ${color}`}>
            <Icon weight="duotone" size={26} />
            {stack.includes(title) && <span className="absolute -bottom-1.5 size-1 rounded-full bg-kumo-contrast" />}
          </button>
        ))}
      </div>
      <div className="relative flex min-h-12 shrink-0 items-center gap-2 bg-kumo-base/95 px-3 py-2">
        <span className="flex-1 text-kumo-subtle">{playing ? `Demo · ${tour[step][2]}` : 'Local preview · No computer access'}</span>
        {control && !playing && <Button size="sm" variant="primary" onClick={() => setConnecting(true)}>Connect</Button>}
        <Button size="sm" variant="outline" icon={playing ? Stop : Play} onClick={playing ? stop : play}>
          {playing ? 'Take control' : 'Play demo'}
        </Button>
      </div>
    </section>
  )
}
