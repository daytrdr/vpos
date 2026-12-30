import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, Dialog, InputArea, Switch } from '@cloudflare/kumo'
import {
  ArrowClockwise, ArrowUpRight, ArrowsIn, ArrowsOut, CheckCircle, Compass, CursorClick, Desktop,
  FileText, HandPalm, Lightning, ListChecks, Pause, Planet, Play, Stop, X,
} from '@phosphor-icons/react'
import { ComputerTask, describe, initialVisit, maxCalls } from './computerTask'
import { ComputerDesktop } from './ComputerDesktop'
import { ComputerScreen } from './ComputerScreen'

const samples = [
  [FileText, 'Make a checklist', 'Create a new note with a practical packing checklist for a two-night Oregon coast trip. Group it by daypack, clothing and gear.'],
  [Compass, 'Read the screen', 'Summarize what is visible on this desktop. Point out two useful things I can do next.'],
  [ListChecks, 'Index my files', 'Show my workspace in Files, then create a fresh note with an index of the files you can see. Do not change any existing files.'],
] as const
const phases = {
  idle: 'Ready', reading: 'Checking the desktop', thinking: 'Reading the screen', applying: 'Working',
  review: 'Review needed', paused: 'Paused', done: 'Complete', stopped: 'Stopped', lost: 'Disconnected',
}

export const ComputerSession = ({ name, runner, onDisconnect, children, sessionLabel, modelLabel }: {
  name: string
  runner: ComputerTask
  onDisconnect: () => void
  children?: ReactNode
  sessionLabel?: string
  modelLabel?: string
}) => {
  const state = useSyncExternalStore(runner.subscribe, runner.getSnapshot)
  const { phase, activity, calls, proposal, message } = state
  const [draft, setDraft] = useState('')
  const [manual, setManual] = useState(false)
  const [answer, setAnswer] = useState('')
  const active = ['reading', 'thinking', 'applying', 'review'].includes(phase)
  const control = runner.link.control
  const [taken, setTaken] = useState<'held' | 'returning'>()
  const finishControl = useRef<() => Promise<unknown>>(null)
  // An input Orbit already sent finishes first.
  const driving = taken && !active && control
  // Until the owner picks a size, the desktop is large while they use it.
  const [size, setSize] = useState<'large' | 'small'>()
  const expanded = size ? size === 'large' : Boolean(driving)
  const editable = !active && phase !== 'lost' && !taken
  const running = active && !proposal
  const latest = activity.at(-1)
  const saved = activity.find(item => item.note)
  const [showNote, setShowNote] = useState(false)
  const [showActivity, setShowActivity] = useState(false)
  const recent = useRef<HTMLDivElement>(null)
  const native = runner.link.workspaceActions
  const paused = phase === 'paused'
  const finished = phase === 'done' || phase === 'stopped'
  const destination = native && !manual && !paused && initialVisit(draft)
  const submit = (openFirst = false) => {
    if (!editable) return
    setShowNote(false)
    setShowActivity(false)
    if (paused) {
      runner.resume(answer)
      setAnswer('')
    } else if (draft.trim()) {
      runner.start(draft, manual, openFirst)
      setDraft('')
      setAnswer('')
    }
  }

  const takeControl = () => {
    runner.pause('Paused while you used the desktop.')
    setTaken('held')
  }
  const returnControl = async () => {
    setTaken('returning')
    await finishControl.current?.()
    await runner.refresh()
    setTaken(undefined)
  }

  useEffect(() => {
    const pauseHidden = () => { if (document.hidden) runner.pause('Paused while this tab was hidden.') }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || showNote) return
      if (active) runner.pause()
      else setSize(undefined)
    }
    document.addEventListener('visibilitychange', pauseHidden)
    window.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('visibilitychange', pauseHidden)
      window.removeEventListener('keydown', key)
    }
  }, [active, runner, showNote])

  useEffect(() => {
    if (recent.current) recent.current.scrollTop = showActivity || running ? recent.current.scrollHeight : 0
  }, [activity, running, showActivity])

  return (
    <section aria-label={name + '’s connected computer'}
      className={`@container flex min-h-0 flex-col overflow-hidden border border-kumo-line bg-kumo-base text-sm text-kumo-default ${expanded ? 'fixed inset-0 z-50' : 'h-full rounded-2xl'}`}>
      <header className="flex shrink-0 items-center gap-2 border-b border-kumo-line px-3 py-2">
        <Desktop size={20} weight="duotone" className="text-kumo-subtle" />
        <strong className="min-w-0 flex-1 truncate">{name}’s computer</strong>
        {sessionLabel && <span className="hidden text-xs text-kumo-subtle @lg:block">{sessionLabel}</span>}
        {active && <>
          {running && <Button variant="outline" size="sm" icon={Pause} onClick={() => runner.pause()}>Pause</Button>}
          <Button variant="secondary-destructive" size="sm" icon={Stop} onClick={() => runner.stop()}>Stop</Button>
        </>}
        {control && !taken && <Button size="sm" variant="outline" icon={CursorClick} aria-label="Take control" title="Take control"
          onClick={takeControl}><span className={active ? 'hidden @lg:inline' : ''}>Take control</span></Button>}
        {driving && <Button size="sm" variant="primary" loading={taken === 'returning'} onClick={() => void returnControl()}>Hand back control</Button>}
        {!children && !active && !taken && <Button size="sm" variant="ghost" shape="square" aria-label="Refresh desktop"
          icon={ArrowClockwise} onClick={() => void runner.refresh()} />}
        {!children && <Button size="sm" shape="square" variant="ghost" aria-label={expanded ? 'Exit expanded view' : 'Expand computer'}
          icon={expanded ? ArrowsIn : ArrowsOut} onClick={() => setSize(expanded ? 'small' : 'large')} />}
        <Button size="sm" variant="ghost" shape="square" aria-label="Disconnect" title="Disconnect" icon={X} onClick={onDisconnect} />
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto @4xl:flex-row">
        <div className="@container/desktop min-h-36 flex-1 [container-type:size] @4xl:min-w-0">
          {driving ? <ComputerDesktop name={name} control={control} finish={finishControl} onLost={() => runner.close()} />
            : <ComputerScreen state={state} runner={runner}>{children}</ComputerScreen>}
        </div>
        <div className="flex max-h-[62%] shrink-0 flex-col gap-2 overflow-y-auto border-t border-kumo-line px-4 py-3 @4xl:max-h-none @4xl:w-[356px] @4xl:border-t-0 @4xl:border-l @4xl:p-5">
          <div className="flex shrink-0 items-center gap-2" role="status" aria-live="polite">
            <span className="grid size-7 shrink-0 place-items-center rounded-full bg-kumo-brand/10 text-kumo-brand">
              {phase === 'done' ? <CheckCircle size={19} weight="fill" /> : proposal ? <HandPalm size={17} /> :
                <Planet size={19} weight="duotone" className={running ? 'motion-safe:animate-pulse' : ''} />}
            </span>
            <span className="font-semibold">{driving ? 'You are in control' : phases[phase]}</span>
            <span className="ml-auto text-xs text-kumo-subtle tabular-nums">{calls ? `${calls} / ${maxCalls} screens` : modelLabel ?? 'Orbit model'}</span>
          </div>
          <div ref={recent} className="min-h-0 space-y-3 overflow-y-auto @4xl:flex-1">
            {driving && <p className="leading-5 text-kumo-subtle">
              Your mouse and keyboard work on the desktop. Orbit does nothing and sees nothing until you hand back control{paused && ' and resume the task'}. Press Shift+Esc to leave the desktop with the keyboard.
            </p>}
            {phase === 'idle' && !driving && <div className="hidden py-3 @4xl:block">
              <h3 className="text-lg font-semibold tracking-tight">What can I do for you?</h3>
              <p className="mt-1 text-sm leading-5 text-kumo-subtle">Give me the outcome. I’ll work through the steps and check the result.</p>
            </div>}
            {state.task && <p className={finished ? 'truncate text-xs text-kumo-subtle' : 'line-clamp-3 break-words text-kumo-subtle'} title={state.task}>{state.task}</p>}
            {message && !driving && <p role="status" className="rounded-xl bg-kumo-tint p-3 leading-5 whitespace-pre-wrap break-words">{message}</p>}
            {saved?.note && !active && <div className="flex items-center gap-2 rounded-xl border border-kumo-line p-3">
              <FileText size={24} weight="duotone" className="shrink-0 text-kumo-brand" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{saved.note.trim().split('\n')[0]}</p>
                <p className="text-xs text-kumo-subtle">Saved in Workspace</p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setShowNote(true)}>Read note</Button>
              <Dialog.Root open={showNote} onOpenChange={setShowNote}>
                <Dialog size="lg" className="space-y-4 p-6">
                  <div className="flex items-center justify-between gap-4">
                    <Dialog.Title className="text-lg font-semibold">Note at time of save</Dialog.Title>
                    <Button shape="square" variant="ghost" icon={X} aria-label="Close note" onClick={() => setShowNote(false)} />
                  </div>
                  <Dialog.Description className="text-xs break-all text-kumo-subtle">{saved.title}. Open Files on the computer to see later edits.</Dialog.Description>
                  <div className="max-h-[55vh] overflow-auto text-sm leading-6 whitespace-pre-wrap break-words">{saved.note}</div>
                </Dialog>
              </Dialog.Root>
            </div>}
            {finished && activity.length > 0 && <Button variant="ghost" size="sm"
              aria-expanded={showActivity} onClick={() => setShowActivity(!showActivity)}>
              {showActivity ? 'Hide activity' : 'View activity'} ({activity.length})
            </Button>}
            {activity.length > 0 && (!finished || showActivity) && (
              <ol aria-label="Task activity" className="space-y-2 border-l-2 border-kumo-line pl-3">
                {activity.map((item, i) => (
                  <li key={i} className="text-xs leading-5 break-words">
                    <details>
                      <summary className="cursor-pointer text-kumo-default">
                        <bdi className="font-medium">{item.action === 'scrollDown' ? 'Scrolled down'
                          : item.action === 'scrollUp' ? 'Scrolled up' : item.title}</bdi>
                      </summary>
                      <p className="pl-4 whitespace-pre-wrap text-kumo-subtle">{item.note ?? item.reason}</p>
                    </details>
                  </li>
                ))}
              </ol>
            )}
            {running && <div className="h-1 overflow-hidden rounded-full bg-kumo-tint">
              <div className="h-full rounded-full bg-kumo-brand motion-safe:animate-pulse" style={{ width: (calls || 0.5) * 100 / maxCalls + '%' }} />
            </div>}
            {running && !message && <p className="text-xs leading-5 text-kumo-subtle">
              {phase === 'thinking' ? latest ? 'Checking the result and deciding what comes next…' : 'Looking at the desktop and planning the first step…' : 'Waiting for the desktop to settle…'}
            </p>}
            {phase === 'idle' && !driving && <div className="hidden flex-col gap-1 @4xl:flex">
              {samples.filter((_, i) => native || i === 1).map(([Icon, label, text]) =>
                <Button key={label} variant="ghost" type="button" className="!h-10 !justify-start" onClick={() => setDraft(text)}>
                  <Icon size={17} className="text-kumo-subtle" />{label}<ArrowUpRight className="ml-auto text-kumo-subtle" />
                </Button>)}
            </div>}
          </div>
          {proposal && <div className="shrink-0 space-y-2">
            <div className="max-h-44 overflow-auto rounded-xl bg-kumo-tint p-3 font-medium whitespace-pre-wrap break-words">
              <bdi>{describe(proposal)}{proposal.action === 'note' && '\n\n' + proposal.text}</bdi>
            </div>
            <p className="max-h-24 overflow-auto break-words text-kumo-subtle">{proposal.reason}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={runner.approve}>Approve &amp; continue</Button>
              <Button onClick={runner.skip}>Skip</Button>
            </div>
          </div>}
          {editable && <form className="flex shrink-0 flex-col gap-2 border-t border-kumo-line pt-3" onSubmit={e => { e.preventDefault(); submit() }}>
            <InputArea aria-label={paused ? 'Reply or redirect' : 'Computer task'} rows={2} value={paused ? answer : draft}
              maxLength={paused ? 500 : 1000} onChange={e => (paused ? setAnswer : setDraft)(e.target.value)}
              placeholder={paused ? 'Reply or redirect me…' : finished ? 'What should I do next?' : 'Describe a task…'} onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit() }
              }} />
            {!paused && <>
              <Switch label="Review every input" size="sm" checked={manual} onCheckedChange={setManual} />
              <p className="text-xs leading-4 text-kumo-subtle">
                {manual ? 'You approve every input.' : runner.link.publicResearch ? 'I can research public pages, search for terms from your request, switch apps, scroll and save one new note. Other inputs need review.' : native ? 'I can open apps, scroll and save one new note. You approve links, clicks, typing and keys.' :
                  'Basic connection. I can scroll. You approve clicks, typing and keys.'}
                {' '}Running shares your task, actions and up to {maxCalls} screens with your model over eight active minutes. Usage charges may apply.
              </p>
            </>}
            {destination && <div className="rounded-lg bg-kumo-tint p-2 text-xs">
              <p className="mb-2 break-all"><bdi>{destination}</bdi></p>
              <Button type="button" className="w-full" variant="primary" icon={ArrowUpRight} onClick={() => submit(true)}>Open this link &amp; run</Button>
            </div>}
            <div className="flex gap-2">
              <Button className="flex-1" type="submit" variant={destination ? 'outline' : 'primary'} icon={paused ? Play : Lightning}
                disabled={!paused && !draft.trim()}>{paused ? answer.trim() ? 'Reply & resume' : 'Resume' : destination ? 'Run with link review' : 'Run task'}</Button>
              {paused && <Button type="button" variant="outline" onClick={() => runner.stop()}>Stop</Button>}
            </div>
          </form>}
          {active && <p className="mt-auto text-xs leading-5 text-kumo-subtle">Press Esc to pause. {children ? 'Use the desktop to take over.' : control ? 'Take control to use the desktop yourself.' : 'Disconnect to take over.'}</p>}
        </div>
      </div>
    </section>
  )
}
