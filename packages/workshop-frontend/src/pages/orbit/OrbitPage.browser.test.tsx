/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { Toasty, TooltipProvider } from '@cloudflare/kumo'
import type { Overseer } from '@gadgets/workshop-shared/api'
import '../../styles.css'
import { OrbitWorkspace } from './OrbitWorkspace'

const api = vi.hoisted(() => {
  const user = { id: 'example', name: 'Example', type: 'user' }
  const model = { id: 'opus-foundry', name: 'Opus on Azure', type: 'agent' as const }
  const lease = () => ({ [Symbol.dispose]() {} })
  const stub = {
    subscribeToChat: lease, viewChat: lease, onRpcBroken: () => {},
    subscribeToWorkpieces: async () => lease(), subscribeToActions: async () => lease(),
    listActions: async () => ({ entries: [] }), listPreApprovableActions: async () => [],
    listChats: async () => [{ id: 0, title: 'Main conversation', mode: 'review', lastActive: new Date(), started: new Date() }],
    listModels: async () => [model], getChatHistory: async () => ({ messages: [] }),
    sendChatMessage: vi.fn<Overseer['sendChatMessage']>(async () => {}),
    setOrbitSettings: vi.fn<Overseer['setOrbitSettings']>(async () => {}),
  }
  const auth = { whoami: async () => user, getPreferredModel: async () => null }
  return { auth, user, model, stub, overseer: { stub } }
})
vi.mock('../../AuthContext', () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: api.auth, currentUser: api.user, isCurrentUserConfirmed: true }),
  useOptionalAuthenticatedApi: () => null,
}))
vi.mock('@tanstack/react-router', async original => ({
  ...await original<typeof import('@tanstack/react-router')>(), useNavigate: () => () => {},
}))
vi.mock('../../useWorkspaceOpen', () => ({
  useWorkspaceOpen: () => ({
    overseer: api.overseer, metadata: { id: 'abc', orbit: { mainChatId: 0, unanswered: 0,
      settings: { name: 'Nova', instructions: '', modelId: api.model.id } } },
  }),
}))

let root: Root
let host: HTMLDivElement
const size = { width: window.innerWidth, height: window.innerHeight }
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  await page.viewport(size.width, size.height)
})

const render = async (width: number, available = true) => {
  await page.viewport(width, 780)
  host = document.body.appendChild(document.createElement('div'))
  host.style.height = '780px'
  root = createRoot(host)
  await act(async () => root.render(
    <TooltipProvider><Toasty>
      <OrbitWorkspace id="abc" models={available ? [api.model] : []} />
    </Toasty></TooltipProvider>,
  ))
}

const click = (label: string) => act(async () => {
  const button = [...document.querySelectorAll('button')].find(el => el.getAttribute('aria-label') === label || el.textContent?.trim() === label)
  if (!button) throw new Error('Missing button ' + label)
  button.click()
})

it('opens the main chat beside the desktop and sends a starter with the pinned profile', async () => {
  await render(1120)
  expect(host.textContent).toContain('Meet Nova')
  expect(host.querySelector('[aria-label="Nova’s computer"]')!.getClientRects()).toHaveLength(1)
  await click('Plan my day')
  await click('Send message')
  expect(api.stub.sendChatMessage).toHaveBeenCalledWith(0, expect.stringContaining('plan today'), api.model.id, expect.anything())
  await click('Personalize Orbit')
  const name = document.querySelector<HTMLInputElement>('input[value="Nova"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Juniper')
    name.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('Save preferences')
  expect(api.stub.setOrbitSettings).toHaveBeenCalledWith(expect.objectContaining({ name: 'Juniper', modelId: api.model.id }))
})

it.each([360, 1120])('keeps both daily brief fields inside the settings dialog at %i px', async width => {
  await render(width)
  await click('Personalize Orbit')
  await click('Daily brief')
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  const time = dialog.querySelector<HTMLInputElement>('input[type="time"]')!
  const zone = dialog.querySelector<HTMLInputElement>('input[placeholder="America/Chicago"]')!
  expect(zone.getBoundingClientRect().right).toBeLessThanOrEqual(dialog.getBoundingClientRect().right)
  expect(time.getBoundingClientRect().left).toBeGreaterThanOrEqual(dialog.getBoundingClientRect().left)
  expect(dialog.scrollWidth).toBe(dialog.clientWidth)
})

it('opens chat first on a phone and blocks sending without an eligible model', async () => {
  await render(360, false)
  const desktop = host.querySelector('[aria-label="Nova’s computer"]')!
  expect(desktop.getClientRects()).toHaveLength(0)
  expect(host.querySelector<HTMLTextAreaElement>('textarea')!.disabled).toBe(true)
  await click('Computer')
  expect(desktop.getClientRects()).toHaveLength(1)
  expect(host.scrollWidth).toBe(host.clientWidth)
  await click('Chat')
  expect(desktop.getClientRects()).toHaveLength(0)
})
