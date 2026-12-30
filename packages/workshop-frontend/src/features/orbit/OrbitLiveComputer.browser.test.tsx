/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@cloudflare/kumo'
import { page, userEvent } from 'vitest/browser'
import type { OrbitComputer as PairedComputer, OrbitComputerChange, OrbitComputerStep } from '@gadgets/workshop-shared/api'
import { OrbitComputer } from './OrbitComputer'
import type { ComputerControl } from './OrbitLiveComputer'
import { ComputerTask } from './computerTask'
import type { ComputerLink } from './computerLink'
import { ComputerSession } from './ComputerSession'
import '../../styles.css'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement
const click = (name: string) => act(async () => {
  await page.getByRole('button', { name, exact: true }).click()
})
const fill = (label: string, value: string) => act(async () => {
  await page.getByLabelText(label, { exact: true }).fill(value)
})
const target: OrbitComputerStep = { action: 'click', x: 720, y: 850, reason: 'Open Notes' }

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const jpeg = '/9j/AA=='

const connect = async (research = false, { online = true, paired = true } = {}) => {
  host = document.body.appendChild(document.createElement('div'))
  host.style.cssText = 'height:620px;width:360px'
  root = createRoot(host)
  const suggest = vi.fn<ComputerControl['suggest']>().mockResolvedValue(target)
  const actions: unknown[] = []
  const status = { online, paired, pairing: false }
  let revoked = false
  const answer = <T,>(value: T) => vi.fn<() => Promise<T>>(async () => {
    if (revoked) throw new Error('The computer ended the session.')
    return value
  })
  const computer = {
    getStatus: vi.fn<PairedComputer['getStatus']>(async () => ({ ...status })),
    createPairingUrl: vi.fn<PairedComputer['createPairingUrl']>(async () => {
      status.pairing = true
      return '/api/orbit-computer/id#secret'
    }),
    unpair: vi.fn<PairedComputer['unpair']>(async () => { status.paired = status.online = false }),
    open: vi.fn<PairedComputer['open']>(async () => ({ workspaceActions: research, takeControl: true })),
    watch: answer(null as OrbitComputerChange | null), input: vi.fn<PairedComputer['input']>(async () => {}),
    check: answer(undefined), preview: answer(jpeg), capture: answer({ id: 'frame-1', jpeg }),
    apply: vi.fn<PairedComputer['apply']>(async (frame, step, guided) => {
      if (revoked) throw new Error('The computer disconnected.')
      actions.push({ frame, step, guided })
      return research ? { status: 'applied', receipt: 'Opened https://finance.yahoo.com/quote/MSFT/' } : { status: 'stale' }
    }),
    close: vi.fn<PairedComputer['close']>(async () => {}), [Symbol.dispose]: vi.fn<() => void>(),
  }
  await act(async () => root.render(<TooltipProvider>
    <OrbitComputer name="Nova" workpieces={[]} onOpen={() => {}} control={{ modelId: 'profile', suggest,
      computer: async () => computer as unknown as Awaited<ReturnType<ComputerControl['computer']>> }} />
  </TooltipProvider>))
  expect(computer.getStatus).not.toHaveBeenCalled()
  await click('Connect')
  return { suggest, actions, computer, status, revoke: () => { revoked = true } }
}

const connectForTask = async (research = false) => {
  const connected = await connect(research)
  await expect.element(page.getByLabelText('Computer task', { exact: true })).toBeVisible()
  await fill('Computer task', 'Open Notes')
  return connected
}

it('keeps a pairing address until it is used, then opens that computer, and leaves it on disconnect', async () => {
  const { computer, status } = await connect(false, { online: false, paired: true })
  await click('Pair another computer')
  await expect.element(page.getByText(`sudo orbit-pair '${location.origin}/api/orbit-computer/id#secret'`)).toBeVisible()
  // The computer being replaced comes back first.
  status.online = true
  const polls = computer.getStatus.mock.calls.length
  await expect.poll(() => computer.getStatus.mock.calls.length, { timeout: 7000 }).toBeGreaterThan(polls + 1)
  expect(computer.open).not.toHaveBeenCalled()
  expect(host.textContent).toContain('secret')
  status.pairing = false
  await expect.element(page.getByLabelText('Computer task', { exact: true }), { timeout: 5000 }).toBeVisible()
  expect(host.textContent).not.toContain('secret')
  await click('Disconnect')
  expect(computer.close).toHaveBeenCalledOnce()
  // Still online, but the owner chose to leave: only they can start another session.
  await expect.element(page.getByText('Your computer is ready')).toBeVisible()
  expect(computer.open).toHaveBeenCalledOnce()
  await click('Unpair')
  await expect.element(page.getByText('Connect a Linux computer')).toBeVisible()
})

it('runs the answered public lookup directly after Reply & resume', async () => {
  const { suggest, actions } = await connectForTask(true)
  const step: OrbitComputerStep = { action: 'lookup', source: 'Yahoo Finance', query: 'Microsoft', reason: 'Find the listing' }
  suggest.mockResolvedValueOnce({ action: 'ask', reason: 'Which company?' }).mockResolvedValueOnce(step)
  await fill('Computer task', 'Find a company quote on Yahoo Finance')
  await click('Run task')
  expect(actions).toEqual([])
  await fill('Reply or redirect', 'Microsoft')
  await click('Reply & resume')
  expect(actions).toEqual([{ frame: 'frame-1', step, guided: false }])
  expect(host.textContent).not.toContain('Approve & continue')
  await click('Stop')
})

it('shares just the reviewed JPEG and a task on request, and refuses a stale target', async () => {
  const { suggest, actions } = await connectForTask()
  expect(suggest).not.toHaveBeenCalled()
  await click('Run task')
  const screenshot = host.querySelector('img')!.src.split(',')[1]
  expect(screenshot.startsWith('/9j/')).toBe(true)
  expect(suggest).toHaveBeenCalledExactlyOnceWith({ modelId: 'profile', task: 'Open Notes', completed: [], screenshot }, expect.any(AbortSignal))
  expect(host.textContent).toContain('Click at 720, 850')
  await click('Skip')
  expect(actions).toEqual([])
  await fill('Reply or redirect', 'I can see Notes now. Select it.')
  await click('Reply & resume')
  expect(suggest.mock.calls[1]![0].completed).toEqual([
    expect.stringContaining('Owner declined Click'),
    expect.stringContaining('I can see Notes now'),
  ])
  await click('Approve & continue')
  expect(actions).toEqual([{ frame: 'frame-1', step: target, guided: false }])
  expect(host.textContent).toContain('Nothing was applied')
  expect(host.textContent).not.toContain('Approve & continue')
  await expect.element(page.getByRole('button', { name: 'Approve & continue' })).toBeVisible()
  expect(actions).toHaveLength(1)
  expect(suggest).toHaveBeenCalledTimes(3)
})

it('clears the frame immediately and skips inference if takeover precedes submission', async () => {
  const { revoke, suggest, actions } = await connectForTask()
  revoke()
  await click('Run task')
  expect(suggest).not.toHaveBeenCalled()
  expect(actions).toEqual([])
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).toContain('Disconnected from the computer')
})

it('drops a late proposal after disconnect and clears the local screen', async () => {
  const { suggest, actions, computer } = await connectForTask()
  const pending = Promise.withResolvers<OrbitComputerStep>()
  suggest.mockReturnValueOnce(pending.promise)
  await click('Run task')
  await click('Disconnect')
  await act(async () => pending.resolve(target))
  expect(computer.close).toHaveBeenCalledOnce()
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).not.toContain('Approve & continue')
  expect(actions).toEqual([])
})

it('clears the preview after takeover and never retries an uncertain write', async () => {
  const { revoke, actions, computer } = await connectForTask()
  await click('Run task')
  computer.check.mockResolvedValueOnce(undefined)
  revoke()
  await click('Approve & continue')
  expect(computer.apply).toHaveBeenCalledTimes(1)
  expect(host.querySelector('img')).toBeNull()
  expect(actions).toEqual([])
  expect(host.textContent).toContain('Connection lost')
})

it('hands the desktop to the owner in place of a waiting proposal, and back without running it', async () => {
  const { computer, suggest, actions } = await connectForTask()
  const source = document.createElement('canvas')
  source.width = source.height = 20
  const paint = source.getContext('2d')!
  paint.fillStyle = '#f00'
  paint.fillRect(0, 0, 20, 20)
  const red = source.toDataURL('image/jpeg').split(',')[1]!
  // A real computer waits a moment before saying that nothing changed.
  computer.watch.mockImplementation(async () => { await new Promise(resolve => setTimeout(resolve, 50)); return null })
  computer.watch.mockResolvedValueOnce({ x: 100, y: 200, jpeg: red })
  await click('Run task')
  await expect.element(page.getByRole('button', { name: 'Approve & continue' })).toBeVisible()
  await click('Take control')
  const desktop = page.getByRole('application')
  await expect.element(desktop).toHaveFocus()
  const canvas = desktop.element() as HTMLCanvasElement
  await expect.poll(() => canvas.getContext('2d')!.getImageData(110, 210, 1, 1).data[0]).toBeGreaterThan(200)
  expect(host.textContent).not.toContain('Approve & continue')

  await act(async () => { await desktop.click({ position: { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 } }) })
  await act(async () => { await userEvent.keyboard('a{Escape}') })
  const events = () => computer.input.mock.calls.flatMap(([sent]) => sent)
  const near = { x: expect.closeTo(720, -1), y: expect.closeTo(450, -1) }
  expect(events()).toEqual(expect.arrayContaining([{ ...near, buttons: 1 }, { ...near, buttons: 0 }]))
  expect(events().filter(event => 'key' in event)).toEqual([
    { key: 97, down: true }, { key: 97, down: false }, { key: 0xff1b, down: true }, { key: 0xff1b, down: false },
  ])
  await act(async () => { await userEvent.keyboard('{Shift>}{Escape}{/Shift}') })
  await expect.element(desktop).not.toHaveFocus()
  // Leaving let go of Shift, and the Escape was not the computer's.
  expect(events().slice(-2)).toEqual([{ key: 0xffe1, down: true }, { key: 0xffe1, down: false }])

  // Handing back waits for the owner's last input, and for what is still being watched.
  const typed = Promise.withResolvers<void>()
  computer.input.mockReturnValueOnce(typed.promise)
  await desktop.element().focus()
  await act(async () => { await userEvent.keyboard('b') })
  const captures = computer.capture.mock.calls.length
  await click('Hand back control')
  await new Promise(resolve => setTimeout(resolve, 200))
  const watches = computer.watch.mock.calls.length
  expect(computer.capture.mock.calls.length).toBe(captures)
  await act(async () => typed.resolve())
  await expect.element(page.getByRole('button', { name: 'Resume' })).toBeVisible()
  expect(host.querySelector('canvas')).toBeNull()
  expect(computer.capture.mock.calls.length).toBe(captures + 1)
  expect(computer.watch.mock.calls.length).toBe(watches)
  expect(suggest).toHaveBeenCalledOnce()
  expect(actions).toEqual([])
})

const taskSession = async (suggestion: OrbitComputerStep) => {
  host = document.body.appendChild(document.createElement('div'))
  host.style.cssText = 'height:680px;width:950px'
  root = createRoot(host)
  const canvas = document.createElement('canvas')
  canvas.width = 1440
  canvas.height = 900
  const jpeg = canvas.toDataURL('image/jpeg').split(',')[1]!
  const apply = vi.fn<ComputerLink['apply']>().mockResolvedValue({ receipt: 'Saved and verified Workspace/Guide.txt' })
  const runner = new ComputerTask({
    workspaceActions: true, publicResearch: true, preview: undefined,
    capture: async () => ({ id: 'live', jpeg }), active: async () => {}, close: async () => {}, apply,
  }, { modelId: 'pilot', suggest: async () => suggestion }, async () => {})
  await act(async () => root.render(<TooltipProvider>
    <ComputerSession name="Nova" runner={runner} onDisconnect={runner.close}>
      <div>Viewer</div>
    </ComputerSession>
  </TooltipProvider>))
  return { apply, runner }
}

it('shows the exact owner link and opens it only through the dedicated action', async () => {
  const { apply, runner } = await taskSession({ action: 'done', reason: 'Page loaded' })
  const url = 'https://www.debian.org/social_contract'
  await fill('Computer task', 'Visit ' + url + ' and read')
  await expect.element(page.getByText(url, { exact: true })).toBeVisible()
  expect(apply).not.toHaveBeenCalled()
  await click('Open this link & run')
  expect(apply).toHaveBeenCalledExactlyOnceWith('live', expect.objectContaining({ action: 'visit', url }))
  expect(runner.getSnapshot()).toMatchObject({ phase: 'done', calls: 1 })
  await click('View activity (1)')
  await expect.element(page.getByText('Visit ' + url, { exact: true })).toBeVisible()
  expect(host.querySelector('textarea')!.value).toBe('')
})

it('keeps the proposed target visible and discards the approval on pointer takeover or Escape', async () => {
  const { apply, runner } = await taskSession(target)
  await fill('Computer task', 'Open Notes')
  await click('Run task')
  const ring = page.getByRole('img', { name: 'Proposed target' })
  await expect.element(ring).toBeVisible()
  expect(getComputedStyle(ring.element()).backgroundColor).toBe('rgba(0, 0, 0, 0)')
  await act(async () => { await page.getByRole('img', { name: 'Linux desktop for this step' }).click() })
  expect(runner.getSnapshot()).toMatchObject({ phase: 'paused', proposal: undefined })
  await click('Resume')
  await expect.element(ring).toBeVisible()
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  expect(runner.getSnapshot()).toMatchObject({ phase: 'paused', proposal: undefined })
  expect(apply).not.toHaveBeenCalled()
})
