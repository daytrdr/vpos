import type { RpcStub } from 'capnweb'
import type { OrbitComputer, OrbitComputerRequest, OrbitComputerStep as Step } from '@gadgets/workshop-shared/api'
import type { ComputerFrame, ComputerLink } from './computerLink'

export type ComputerControl = {
  modelId: string | null
  suggest: (request: OrbitComputerRequest, signal?: AbortSignal) => Promise<Step>
  /** The paired computer, which the caller disposes. */
  computer: () => Promise<RpcStub<OrbitComputer>>
}

export const describe = (step: Step) => {
  switch (step.action) {
    case 'open': return 'Open ' + step.app
    case 'visit': return 'Visit ' + step.url
    case 'lookup': return 'Look up “' + step.query + '” on ' + step.source
    case 'note': return 'Create a new note'
    case 'type': return 'Type “' + step.text + '”'
    case 'key': return 'Press ' + step.key
    case 'wait': return 'Wait for the screen'
    case 'done': return 'Task complete'
    case 'ask': return 'Your help is needed'
    default: {
      const label = { click: 'Click', doubleClick: 'Double-click', scrollUp: 'Scroll up', scrollDown: 'Scroll down' }
      return label[step.action] + ' at ' + step.x + ', ' + step.y
    }
  }
}

type Phase = 'idle' | 'reading' | 'thinking' | 'applying' | 'review' | 'paused' | 'done' | 'stopped' | 'lost'
type Entry = { action: Step['action'] | 'owner' | 'skip'; title: string; reason: string; note?: string }
export type TaskState = {
  phase: Phase
  task: string
  calls: number
  activity: Entry[]
  message: string
  frame?: ComputerFrame
  proposal?: Step
  reviewAll: boolean
}

export const maxCalls = 32
const activeBudget = 480_000
const initial: TaskState = { phase: 'idle', task: '', calls: 0, activity: [], message: '', reviewAll: false }
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * This allowlist is deliberately independent of the model's description of an action.
 */
export const canRun = (step: Step, workspaceActions: boolean) =>
  step.action === 'scrollDown' || step.action === 'scrollUp' ||
  (workspaceActions && (step.action === 'open' || step.action === 'note'))

const researchSources = {
  'Yahoo Finance': /\b(yahoo\s*finance|finance\.yahoo\.com|stock|ticker|share price)\b/i,
  Wikipedia: /\b(wiki|wikipedia)\b/i,
  Web: /\b(web search|search (?:the )?(?:web|internet|online)|research online|duckduckgo)\b/i,
}
const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim()

/** Only terms the owner supplied may be sent to a search provider without review. */
export function publicNavigation(step: Step, ...ownerMessages: string[]) {
  const authorized = (source: RegExp) => ownerMessages.some(message => source.test(message))
  const requested = (text: string) => {
    const term = normalize(text)
    if (!term) return false
    // The source and search term can come from different owner messages,
    // but a term must occur intact in one message.
    return ownerMessages.some(message => {
      const input = normalize(message)
      for (let i = input.indexOf(term); i >= 0; i = input.indexOf(term, i + 1)) {
        if (!/[a-z0-9]/.test(input[i - 1] ?? '') && !/[a-z0-9]/.test(input[i + term.length] ?? '')) return true
      }
      return false
    })
  }
  if (step.action === 'lookup') {
    return authorized(researchSources[step.source]) && requested(step.query)
  }
  if (step.action !== 'visit') return false
  // No broad origin grant. Only fixed public reference paths, with no fragments,
  // credentials, free-form parameters, or possible account operations.
  const quote = step.url.match(/^https:\/\/finance\.yahoo\.com\/quote\/([a-zA-Z0-9.-]{1,15})\/?$/)
  if (authorized(researchSources['Yahoo Finance']) && quote && /^[a-z0-9]/i.test(quote[1]!)) {
    return requested(quote[1]!)
  }
  const article = step.url.match(/^https:\/\/en\.wikipedia\.org\/wiki\/([A-Za-z0-9_()-]{1,80})$/)
  if (article && requested(article[1]!.replaceAll('_', ' '))) return authorized(researchSources.Wikipedia)
  return false
}

/**
 * Only a single plain HTTPS address at the beginning of an owner command earns
 * a shortcut. The button displays the exact destination. No model or page text
 * can supply it, authorize redirects as new inputs, or reuse the approval.
 */
export const initialVisit = (task: string) => {
  const url = task.trim().match(/^(?:visit|open|go to) (https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/[a-z0-9._~/-]*)?)(?=\s|$)/i)?.[1]
  if (!url || url.length > 180 || url.endsWith('.') || !url.startsWith('https://')) return
  try {
    const normalized = new URL(url)
    if (normalized.href === url || normalized.href === url + '/') return url
  } catch { /* A malformed URL is never an approved destination. */ }
}

/**
 * One runner per session. A run is a bounded sequence, never a queue of future inputs.
 * A new generation invalidates every outstanding read, decision and timer.
 */
export class ComputerTask {
  private state = initial
  private listeners = new Set<() => void>()
  private generation = 0
  private controller?: AbortController
  private writing = false
  private expires = 0
  private remaining = activeBudget
  private pending?: { phase: 'paused' | 'stopped'; message: string }
  private lastScreen = ''
  private waits = 0
  private repeats = 0
  private stale = 0
  private last = ''
  private lookup = ''
  private reviewLinks = false
  private deadline?: ReturnType<typeof setTimeout>

  constructor(
    readonly link: ComputerLink,
    private readonly control: Pick<ComputerControl, 'modelId' | 'suggest'>,
    private readonly sleep = delay,
  ) {}

  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private update(change: Partial<TaskState>) {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener()
  }

  private unattended() {
    return ['thinking', 'reading', 'applying', 'review'].includes(this.state.phase)
  }

  private cancel() {
    ++this.generation
    this.controller?.abort()
    clearTimeout(this.deadline)
  }

  close = (message = 'Disconnected from the computer. Connect again to continue.') => {
    if (this.state.phase === 'lost') return
    if (this.writing) message = 'Connection lost during input. Check the desktop before repeating the action.'
    this.cancel()
    this.lastScreen = this.last = this.lookup = ''
    void this.link.close()
    this.update({ ...initial, phase: 'lost', message })
  }

  private interrupt(phase: 'paused' | 'stopped', message: string) {
    if (this.state.phase === 'lost') return
    if (this.writing) {
      // Delivery may already have happened. Never repeat an uncertain write on Resume.
      if (this.pending?.phase !== 'stopped') this.pending = { phase, message }
      this.update({ message: 'Finishing the input already sent. No more steps will run.' })
      return
    }
    if (this.unattended() && this.state.phase !== 'review') this.remaining = Math.max(0, this.expires - Date.now())
    this.cancel()
    this.update({ phase, proposal: undefined, message })
  }

  pause = (message = 'Paused. Take over or tell me how to continue.') => {
    if (this.unattended()) this.interrupt('paused', message)
  }

  stop = (message = 'Stopped. Work already saved stays on the computer.') => {
    this.interrupt('stopped', message)
  }

  skip = () => {
    const step = this.state.proposal
    if (!step) return
    this.log({ action: 'skip', title: 'Owner declined ' + describe(step), reason: 'Do not repeat this step.' })
    this.pause('Skipped. Tell me how to continue or resume to try another approach.')
  }

  private log(entry: Entry) {
    const { activity } = this.state
    // One loading indicator per page, even on a slow cold start.
    const replace = entry.action === 'wait' && activity.at(-1)?.action === 'wait'
    this.update({ activity: [...(replace ? activity.slice(0, -1) : activity), entry] })
  }

  async refresh() {
    if (!['idle', 'done', 'paused', 'stopped'].includes(this.state.phase)) return
    const token = this.generation
    try {
      const frame = await this.link.capture()
      if (this.generation === token) this.update({ frame })
    } catch {
      if (this.generation === token) this.close()
    }
  }

  start = (task: string, reviewAll: boolean, openFirst = false) => {
    if (!['idle', 'done', 'stopped'].includes(this.state.phase) || !task.trim() || !this.control.modelId) return
    this.cancel()
    this.last = this.lookup = ''
    this.stale = this.repeats = 0
    this.remaining = activeBudget
    this.lastScreen = ''
    this.waits = 0
    const destination = this.link.workspaceActions && !reviewAll && initialVisit(task)
    this.reviewLinks = Boolean(destination && !openFirst)
    const url = openFirst && destination
    this.update({ ...initial, task: task.trim(), reviewAll, frame: url ? undefined : this.state.frame })
    this.begin(url ? { action: 'visit', url, reason: 'You chose to open this page when starting the task.' } : undefined)
  }

  resume = (answer = '') => {
    if (this.state.phase !== 'paused') return
    if (answer.trim()) this.log({ action: 'owner', title: 'Owner clarification', reason: answer.trim().slice(0, 500) })
    this.last = this.lookup = ''
    this.repeats = this.stale = this.waits = 0
    this.begin()
  }

  approve = () => {
    if (this.state.phase !== 'review' || !this.state.proposal) return
    this.begin(this.state.proposal)
  }

  private begin(approved?: Step) {
    this.cancel()
    this.expires = Date.now() + this.remaining
    this.controller = new AbortController()
    this.deadline = setTimeout(() => this.finishPartial(),
      Math.max(0, this.expires - Date.now()))
    this.update({ phase: approved ? 'applying' : 'reading', proposal: undefined, message: '' })
    const token = this.generation
    void this.advance(token, approved).catch(() => {
      if (token === this.generation) this.close('Disconnected from the computer. Connect again to continue.')
    })
  }

  private current(token: number) {
    if (token !== this.generation) return false
    if (document.hidden) this.pause('Paused while this tab was hidden.')
    else if (Date.now() >= this.expires) this.finishPartial()
    return token === this.generation
  }

  private async advance(token: number, approved?: Step) {
    const { modelId, suggest } = this.control
    if (!modelId) return
    if (approved && !this.state.frame) {
      const frame = await this.link.capture()
      if (!this.current(token)) return
      this.update({ frame })
    }
    let malformed = false
    let recovery = ''
    while (this.current(token)) {
      let step = approved
      if (!step) {
        if (this.state.calls >= maxCalls) return this.finishPartial()
        this.update({ phase: 'reading' })
        let frame = await this.link.capture()
        if (!this.current(token)) return
        // Give a slow page time to change locally. Identical loading frames
        // should not consume a series of paid observations.
        for (let n = 0; n < 3 && this.waits && frame.jpeg === this.lastScreen; n++) {
          await this.sleep(1250)
          if (!this.current(token)) return
          frame = await this.link.capture()
          if (!this.current(token)) return
        }
        this.update({ frame })
        await this.link.active()
        if (!this.current(token)) return
        this.update({ phase: 'thinking', calls: this.state.calls + 1 })
        try {
          const completed = this.state.activity.map(({ title, reason }) => (title + ' · ' + reason).slice(0, 600))
          if (recovery) completed.push(recovery)
          if (this.state.calls === maxCalls) completed.push('Last observation. Return done with verified results and anything still incomplete. No more actions.')
          step = await suggest({
            modelId, task: this.state.task, screenshot: frame.jpeg,
            completed: completed.slice(-12),
            ...(this.link.publicResearch && { publicResearch: true }),
            ...(this.link.workspaceActions && { workspaceActions: true }),
          }, this.controller!.signal)
        } catch (error) {
          if (!this.current(token)) return
          const reason = error instanceof Error ? error.message : ''
          // Only an invalid proposal is safe to discard and re-plan. A write is never retried.
          if (!malformed && reason.includes('No usable computer step') && this.state.calls < maxCalls) {
            malformed = true
            this.update({ message: 'Checking the desktop again. The last response was unclear.' })
            continue
          }
          this.pause(reason.includes('profile') ? 'Orbit’s model changed or is not available. Reload this page, then reconnect.'
            : reason.includes('Usage limit') ? 'Model usage limit reached. Check your usage before resuming.'
            : 'The model could not read this screen. Check the connection and resume to try again.')
          return
        }
        if (!this.current(token)) return
        malformed = false
        this.update({ message: '' })
        await this.link.active()
        if (!this.current(token)) return
        if (step.action === 'done') {
          this.cancel()
          this.update({ phase: 'done', message: step.reason })
          return
        }
        if (this.state.calls >= maxCalls) return this.finishPartial()
        if (step.action === 'ask') {
          this.log({ action: 'ask', title: 'Question', reason: step.reason })
          return this.pause(step.reason)
        }
        if (step.action === 'note' && this.state.activity.some(item => item.action === 'note')) {
          return this.stop('A note was already saved. Check it before requesting another.')
        }
        // A slow browser launch can look like a failed navigation. A second
        // launch would restart the load in another tab and discard progress.
        if (!this.state.reviewAll && step.action === 'lookup' && this.lookup === describe(step).toLowerCase()) {
          step = { action: 'wait', reason: 'The lookup is already open. Waiting for the page to load.' }
        }
        const signature = describe(step)
        const scroll = step.action === 'scrollUp' || step.action === 'scrollDown'
        const noProgress = scroll ? this.lastScreen === frame.jpeg && this.state.activity.at(-1)?.action === step.action : this.last === signature
        this.repeats = noProgress ? this.repeats + 1 : 0
        this.waits = step.action === 'wait' ? this.waits + 1 : 0
        if (this.waits > 6 || (step.action !== 'wait' && (this.repeats >= 2 || (this.repeats && step.action === 'open')))) {
          if (recovery) return this.finishPartial()
          recovery = 'No progress from ' + signature.slice(0, 250) + '. Do not repeat it. Use another route or summarize what you verified.'
          this.update({ message: 'Checking another way to finish the task…' })
          continue
        }
        const research = this.link.publicResearch && !this.reviewLinks && !this.state.reviewAll
        const replies = this.state.activity.filter(item => item.action === 'owner').map(item => item.reason)
        const navigation = research && publicNavigation(step, this.state.task, ...replies)
        if (step.action !== 'wait' && (this.state.reviewAll || !(canRun(step, this.link.workspaceActions) || navigation))) {
          // A page already showing search results can tempt the model to click
          // an untrusted link. Let it choose a scoped lookup before interrupting.
          if (!recovery && research && !this.state.activity.length &&
            Object.values(researchSources).some(source => source.test(this.state.task))) {
            recovery = 'No input applied. For public research, use lookup with a term copied from the owner request, even if search results are already on screen. Do not click or type to search.'
            this.update({ message: 'Looking for a direct route to the requested page…' })
            continue
          }
          clearTimeout(this.deadline)
          this.remaining = Math.max(0, this.expires - Date.now())
          this.update({ phase: 'review', proposal: step })
          return
        }
      }
      approved = undefined
      this.update({ phase: 'applying', message: step.reason })
      let title = describe(step)
      if (step.action !== 'wait') {
        await this.link.active()
        if (!this.current(token)) return
        this.writing = true
        const wheel = step.action === 'scrollDown' || step.action === 'scrollUp'
        const result = wheel && !this.state.reviewAll
          ? await this.link.apply(this.state.frame!.id, step, true)
          : await this.link.apply(this.state.frame!.id, step)
        this.writing = false
        if (token !== this.generation) return
        if (result?.declined) {
          if (result.declined !== 'CHECK_FILES' && this.finishInterrupt()) return
          this.pending = undefined
          if (result.declined === 'CHECK_FILES') return this.stop('Check Files before trying again. The last write could not be verified.')
          return this.pause('The desktop declined this action. Try a different approach or take over.')
        }
        if (!result) {
          if (this.finishInterrupt() || !this.current(token)) return
          this.last = ''
          this.stale++
          recovery = 'The desktop changed. ' + describe(step).slice(0, 250) + ' was NOT applied. Reassess the new image.'
          if (this.stale >= 2) recovery += ' Avoid that input. Use a direct public lookup or another route. If blocked, report what you could verify.'
          if (this.stale >= 4) return this.finishPartial()
          this.update({ phase: 'reading', message: this.stale > 1 ? 'Finding another way to complete this…' : 'The page changed. Nothing was applied. Checking again…' })
          await this.sleep(500 * this.stale)
          continue
        }
        this.stale = 0
        if (step.action === 'lookup') {
          this.lookup = title.toLowerCase()
          if (result.receipt) title += ' · ' + result.receipt
        } else {
          if (step.action !== 'visit') title = result.receipt || title
          if (!wheel) this.lookup = ''
        }
      }
      recovery = ''
      this.last = describe(step)
      this.lastScreen = this.state.frame!.jpeg
      this.log({ title, action: step.action, reason: step.reason, ...(step.action === 'note' && { note: step.text }) })
      if (this.finishInterrupt() || !this.current(token)) return
      this.update({ phase: 'reading', message: '' })
      // Firefox fades its scrollbars after the document stops moving. Let those
      // pixels settle before spending a model call on the next exact frame.
      await this.sleep(step.action === 'lookup' ? 8500 : step.action === 'visit' ? 3800
        : step.action === 'wait' || 'x' in step ? 2500
        : step.action === 'open' || step.action === 'note' ? 1500 : 700)
    }
  }

  private finishPartial() {
    const progress = this.state.activity.findLast(item => !['wait', 'owner', 'skip', 'ask'].includes(item.action))
    this.stop((progress ? 'I got as far as “' + progress.title + '”. ' : '') +
      'I could not verify the rest of this task. I left the desktop open and preserved your progress.')
  }

  private finishInterrupt() {
    const pending = this.pending
    if (!pending) return false
    this.pending = undefined
    this.interrupt(pending.phase, pending.message)
    return true
  }
}
