/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@cloudflare/kumo'
import { page } from 'vitest/browser'
import type { OrbitComputerStep } from '@gadgets/workshop-shared/api'
import { OrbitComputer } from './OrbitComputer'
import type { ComputerControl } from './OrbitLiveComputer'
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

const connect = async () => {
  host = document.body.appendChild(document.createElement('div'))
  host.style.cssText = 'height:620px;width:360px'
  root = createRoot(host)
  const suggest = vi.fn<ComputerControl['suggest']>().mockResolvedValue(target)
  const canvas = document.createElement('canvas')
  canvas.width = 1440
  canvas.height = 900
  const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve))
  // Decode before the user event so both frame updates settle within React's act.
  const frames = [await createImageBitmap(canvas), await createImageBitmap(canvas)]
  vi.stubGlobal('createImageBitmap', async () => frames.shift())
  const session = 's'.repeat(43)
  const actions: unknown[] = []
  let revoked = 0
  const fetch = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(async (path, init) => {
    expect(path).toMatch(/^http:\/\/127\.0\.0\.1:6081\//)
    const pair = path.endsWith('/pair')
    expect(init.headers).toMatchObject({ Authorization: 'Bearer ' + (pair ? 'test-pairing-code' : session) })
    if (pair) return new Response(session)
    if (revoked) return new Response(null, { status: revoked })
    if (path.endsWith('/frame')) return new Response(image, { headers: { 'X-Orbit-Frame': 'frame-1' } })
    if (path.endsWith('/apply')) {
      actions.push(JSON.parse(String(init.body)))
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

it('shares just the reviewed JPEG and a task on request, and refuses a stale target', async () => {
  const { suggest, actions } = await connect()
  expect(suggest).not.toHaveBeenCalled()
  await click('Send screen for next step')
  const screenshot = host.querySelector('img')!.src.split(',')[1]
  expect(screenshot.startsWith('/9j/')).toBe(true)
  expect(suggest).toHaveBeenCalledExactlyOnceWith({ modelId: 'profile', task: 'Open Notes', completed: [], screenshot })
  expect(host.textContent).toContain('Click at 720, 850')
  await click('Dismiss')
  expect(actions).toEqual([])
  await click('Send screen for next step')
  await click('Apply once')
  expect(actions).toEqual([{ frame: 'frame-1', step: target }])
  expect(host.textContent).toContain('Nothing was applied')
  expect(host.textContent).not.toContain('Apply once')
})

it('clears the frame immediately and skips inference if takeover precedes submission', async () => {
  const { revoke, suggest, actions } = await connect()
  revoke(410)
  await click('Send screen for next step')
  expect(suggest).not.toHaveBeenCalled()
  expect(actions).toEqual([])
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).toContain('Sharing ended')
})

it('drops a late proposal after disconnect and clears the local screen', async () => {
  const { suggest, actions, fetch } = await connect()
  const pending = Promise.withResolvers<OrbitComputerStep>()
  suggest.mockReturnValueOnce(pending.promise)
  await click('Send screen for next step')
  await click('Disconnect')
  await act(async () => pending.resolve(target))
  expect(fetch.mock.calls.some(([path]) => path.endsWith('/close'))).toBe(true)
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).not.toContain('Apply once')
  expect(actions).toEqual([])
})

it('clears the preview after takeover and never retries an uncertain write', async () => {
  const { revoke, actions, fetch } = await connect()
  await click('Send screen for next step')
  revoke()
  await click('Apply once')
  expect(fetch.mock.calls.filter(([path]) => path.endsWith('/apply'))).toHaveLength(1)
  expect(host.querySelector('img')).toBeNull()
  expect(actions).toEqual([])
  expect(host.textContent).toContain('Connection lost')
})
