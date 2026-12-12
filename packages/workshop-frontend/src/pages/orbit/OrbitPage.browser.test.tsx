/* eslint-disable react/react-in-jsx-scope */
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { Toasty, TooltipProvider } from '@cloudflare/kumo'
import type { AiChatMessage, OrbitFollowUp, Overseer } from '@gadgets/workshop-shared/api'
import '../../styles.css'
import { OrbitWorkspace } from './OrbitWorkspace'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const api = vi.hoisted(() => {
  const user = { id: 'example', name: 'Example', type: 'user' }
  const model = { id: 'opus-foundry', name: 'Opus on Azure', type: 'agent' as const }
  const lease = () => ({ [Symbol.dispose]() {} })
  const history: AiChatMessage[] = []
  const followUps: OrbitFollowUp[] = []
  const stub = {
    subscribeToChat: lease, viewChat: lease, onRpcBroken: () => {},
    subscribeToWorkpieces: async () => lease(), subscribeToActions: async () => lease(),
    listActions: async () => ({ entries: [] }), listPreApprovableActions: async () => [],
    listChats: async () => [{ id: 0, title: 'Main conversation', mode: 'review', lastActive: new Date(), started: new Date() }],
    listModels: async () => [model], getChatHistory: async () => ({ messages: history }),
    getChatMessage: async (_id: number, sequence: number) => history[sequence],
    listHooks: async () => [],
    updateOrbitFollowUp: vi.fn<Overseer['updateOrbitFollowUp']>(async () => {}),
    sendChatMessage: vi.fn<Overseer['sendChatMessage']>(async () => {}),
    setOrbitSettings: vi.fn<Overseer['setOrbitSettings']>(async () => {}),
  }
  const auth = { whoami: async () => user, getPreferredModel: async () => null }
  return { auth, user, model, stub, history, followUps, overseer: { stub } }
})
vi.mock('../../AuthContext', () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: api.auth, currentUser: api.user, isCurrentUserConfirmed: true }),
  useOptionalAuthenticatedApi: () => null,
}))
vi.mock('@tanstack/react-router', async original => ({
  ...await original<typeof import('@tanstack/react-router')>(), useNavigate: () => () => {},
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))
vi.mock('../../useWorkspaceOpen', () => ({
  useWorkspaceOpen: () => ({
    overseer: api.overseer, metadata: { id: 'abc', orbit: { mainChatId: 0, unanswered: 0, followUps: api.followUps,
      settings: { name: 'Nova', instructions: '', modelId: api.model.id } } },
  }),
}))

let root: Root
let host: HTMLDivElement
const size = { width: window.innerWidth, height: window.innerHeight }
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  api.history.length = 0
  api.followUps.length = 0
  api.stub.updateOrbitFollowUp.mockClear()
  localStorage.removeItem('orbit-dismiss-abc-0-1')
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

const seedMessages = () => {
  const timestamp = new Date()
  const day = new Date(Date.now() + 86400000 * 2).toISOString().slice(0, 10)
  api.history.push(
    { type: 'message', chatId: 0, sequence: 0, timestamp, author: { ...api.user, type: 'user' }, message: 'Send the lease' },
    { type: 'message', chatId: 0, sequence: 1, timestamp, author: api.model,
      message: `Shall I remind you?\nFollow-up suggestion: Email Dana | ${day} 09:00 America/Chicago` },
  )
}

it('requires confirmation, supports keyboard dismissal and opens the exact source on mobile', async () => {
  seedMessages()
  await render(360)
  expect(host.textContent).toContain('Suggested follow-up')
  expect(host.textContent).toContain('America/Chicago')
  await click('Your message')
  expect(document.querySelector('blockquote')?.textContent).toBe('Send the lease')
  await click('Close')
  await click('Change time')
  const editor = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(editor.scrollWidth).toBe(editor.clientWidth)
  expect(editor.querySelector<HTMLInputElement>('input')?.value).toBe('Email Dana')
  await act(async () => { await userEvent.keyboard('{Escape}') })
  await click('Dismiss')
  expect(api.stub.updateOrbitFollowUp).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('Suggested follow-up')
  await click('Follow up')
  await click('Confirm')
  expect(api.stub.updateOrbitFollowUp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: 'save', title: 'Send the lease', source: { chatId: 0, sequence: 0 },
  }))
})

it('confirms the proposed reminder with its displayed zone', async () => {
  seedMessages()
  await render(1120)
  await click('Confirm')
  expect(api.stub.updateOrbitFollowUp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: 'save', title: 'Email Dana', timeZone: 'America/Chicago', source: { chatId: 0, sequence: 0 },
  }))
})

it('surfaces the due item in the timeline and Tasks with the same revision', async () => {
  seedMessages()
  const item: OrbitFollowUp = { source: { chatId: 0, sequence: 0 }, title: 'Email Dana', status: 'reminded',
    dueAt: Date.now() - 60000, timeZone: 'UTC', revision: 'r1' }
  api.followUps.push(item)
  api.history.push({ chatId: 0, sequence: 2, timestamp: new Date(), author: { id: 'example', name: 'Nova', type: 'gadget' },
    type: 'orbitReminder', items: [{ title: item.title, revision: item.revision }] })
  await render(360)
  expect(host.textContent).toContain('Follow-up reminder')
  expect(host.textContent).not.toContain('Suggested follow-up')
  await click('Snooze 3h')
  expect(api.stub.updateOrbitFollowUp).toHaveBeenCalledWith({ action: 'snooze', revision: 'r1' })
  await click('Tasks')
  expect(host.textContent).toContain('1 open')
  await click('Source message')
  expect(document.querySelector('blockquote')?.textContent).toBe('Send the lease')
})

it('previews only the approved public queries, limits the count and supports removal on mobile', async () => {
  await render(360)
  await click('Personalize Orbit')
  await click('Daily brief')
  for (let i = 1; i <= 3; i++) {
    await click('Add public topic')
    const field = document.querySelector<HTMLInputElement>(`input[aria-label="Public topic ${i}"]`)!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Trail ' + i)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain('Search for “Trail 1”')
  expect(dialog.textContent).not.toContain('Add public topic')
  expect(dialog.scrollWidth).toBe(dialog.clientWidth)
  await click('Remove topic 2')
  await click('Save preferences')
  expect(api.stub.setOrbitSettings).toHaveBeenLastCalledWith(expect.objectContaining({
    watchlist: ['Trail 1', 'Trail 3'],
  }))
})

it('renders plain source text, dated external links and failures beside a daily brief', async () => {
  api.history.push({ type: 'agentNudge', chatId: 0, sequence: 0, timestamp: new Date(),
    author: { type: 'gadget', name: 'Nova', id: 'example' }, orbitBrief: true, orbitWatch: [
      { topic: 'Trail closures', status: 'changed', links: [
        { title: '<b>Trail closed</b>', excerpt: 'Repairs', url: 'https://example.org/notice' },
        { title: 'Invalid source', url: 'javascript:alert(1)' },
      ] },
      { topic: 'Storms', status: 'unavailable' },
    ],
  })
  await render(360)
  const section = host.querySelector('[aria-label="Watchlist updates"]')!
  expect(section.textContent).toContain('<b>Trail closed</b>')
  expect(section.textContent).toContain('Checked')
  expect(section.textContent).toContain('Couldn’t check')
  expect(section.textContent).not.toContain('Invalid source')
  expect(section.querySelector('a')?.rel).toContain('noreferrer')
})
