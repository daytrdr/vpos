/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@cloudflare/kumo'
import { page } from 'vitest/browser'
import type { OrbitComputerStep } from '@gadgets/workshop-shared/api'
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

const connect = async (research = false) => {
  host = document.body.appendChild(document.createElement('div'))
  host.style.cssText = 'height:620px;width:360px'
  root = createRoot(host)
  const suggest = vi.fn<ComputerControl['suggest']>().mockResolvedValue(target)
  const canvas = document.createElement('canvas')
  canvas.width = 1440
  canvas.height = 900
  const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve))
  vi.stubGlobal('createImageBitmap', async () => Object.assign(canvas, { close: () => {} }))
  const session = 's'.repeat(43)
  const actions: unknown[] = []
  let revoked = 0
  const fetch = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(async (path, init) => {
    expect(path).toMatch(/^http:\/\/127\.0\.0\.1:6081\//)
    const pair = path.endsWith('/pair')
    expect(init.headers).toMatchObject({ Authorization: 'Bearer ' + (pair ? 'test-pairing-code' : session) })
    if (pair) return new Response(session, { headers: research ? { 'X-Orbit-Workspace': '1', 'X-Orbit-Research': '1' } : {} })
    if (revoked) return new Response(null, { status: revoked })
    if (path.endsWith('/frame')) return new Response(image, { headers: { 'X-Orbit-Frame': 'frame-1' } })
    if (path.endsWith('/apply')) {
      actions.push(JSON.parse(String(init.body)))
      if (research) return new Response('Opened https://finance.yahoo.com/quote/MSFT/')
      return new Response(null, { status: 409 })
    }
    return new Response(null, { status: 204 })
  })
  vi.stubGlobal('fetch', fetch)
  await act(async () => root.render(<TooltipProvider>
    <OrbitComputer name="Nova" control={{ modelId: 'profile', suggest }} workpieces={[]} onOpen={() => {}} />
  </TooltipProvider>))
  expect(fetch).not.toHaveBeenCalled()
  await click('Connect')
  await fill('Pairing code', 'test-pairing-code')
  await click('Pair computer')
  await expect.element(page.getByLabelText('Computer task', { exact: true })).toBeVisible()
  await fill('Computer task', 'Open Notes')
  return { suggest, actions, fetch, revoke: (status = 403) => { revoked = status } }
}

it('runs the answered public lookup directly after Reply & resume', async () => {
  const { suggest, actions } = await connect(true)
  const step: OrbitComputerStep = { action: 'lookup', source: 'Yahoo Finance', query: 'Microsoft', reason: 'Find the listing' }
  suggest.mockResolvedValueOnce({ action: 'ask', reason: 'Which company?' }).mockResolvedValueOnce(step)
  await fill('Computer task', 'Find a company quote on Yahoo Finance')
  await click('Run task')
  expect(actions).toEqual([])
  await fill('Reply or redirect', 'Microsoft')
  await click('Reply & resume')
  expect(actions).toEqual([{ frame: 'frame-1', step }])
  expect(host.textContent).not.toContain('Approve & continue')
  await click('Stop')
})

it('shares just the reviewed JPEG and a task on request, and refuses a stale target', async () => {
  const { suggest, actions } = await connect()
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
  expect(actions).toEqual([{ frame: 'frame-1', step: target }])
  expect(host.textContent).toContain('Nothing was applied')
  expect(host.textContent).not.toContain('Approve & continue')
  await expect.element(page.getByRole('button', { name: 'Approve & continue' })).toBeVisible()
  expect(actions).toHaveLength(1)
  expect(suggest).toHaveBeenCalledTimes(3)
})

it('clears the frame immediately and skips inference if takeover precedes submission', async () => {
  const { revoke, suggest, actions } = await connect()
  revoke(410)
  await click('Run task')
  expect(suggest).not.toHaveBeenCalled()
  expect(actions).toEqual([])
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).toContain('Sharing ended')
})

it('drops a late proposal after disconnect and clears the local screen', async () => {
  const { suggest, actions, fetch } = await connect()
  const pending = Promise.withResolvers<OrbitComputerStep>()
  suggest.mockReturnValueOnce(pending.promise)
  await click('Run task')
  await click('Disconnect')
  await act(async () => pending.resolve(target))
  expect(fetch.mock.calls.some(([path]) => path.endsWith('/close'))).toBe(true)
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).not.toContain('Approve & continue')
  expect(actions).toEqual([])
})

it('clears the preview after takeover and never retries an uncertain write', async () => {
  const { revoke, actions, fetch } = await connect()
  await click('Run task')
  fetch.mockImplementationOnce(async () => new Response(null, { status: 204 }))
  revoke()
  await click('Approve & continue')
  expect(fetch.mock.calls.filter(([path]) => path.endsWith('/apply'))).toHaveLength(1)
  expect(host.querySelector('img')).toBeNull()
  expect(actions).toEqual([])
  expect(host.textContent).toContain('Connection lost')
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
