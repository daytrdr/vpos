/* eslint-disable react/react-in-jsx-scope */
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { Toasty, TooltipProvider } from '@cloudflare/kumo'
import type { AiChatMessage, AuthenticatedApi, OrbitFollowUp, OrbitMemory, OrbitState, Overseer } from '@gadgets/workshop-shared/api'
import type { GoogleMeetingSession } from '../../../../gatekeeper-google/src/meeting-types'
import type { GmailDraftsSession } from '../../../../gatekeeper-google/src/gmail-drafts-types'
import '../../styles.css'
import { OrbitPage } from './OrbitPage'
import { OrbitWorkspace } from './OrbitWorkspace'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const api = vi.hoisted(() => {
  const user = { id: 'example', name: 'Example', type: 'user' }
  const model = { id: 'opus-foundry', name: 'Opus on Azure', type: 'agent' as const }
  const lease = () => ({ [Symbol.dispose]() {} })
  const history: AiChatMessage[] = []
  const followUps: OrbitFollowUp[] = []
  const memories: OrbitMemory[] = []
  const nextMeeting = vi.fn<GoogleMeetingSession['nextMeeting']>(async () => null)
  const status = vi.fn<GmailDraftsSession['status']>(async () => ({ state: 'empty' as const }))
  const prepare = vi.fn<GmailDraftsSession['prepare']>(async () => {})
  const approvals: { id: number; gatekeeperId: number; type: string; from: string; description: {
    fields: { label: string; value: string; kind: string }[]
  } }[] = []
  const dispose = vi.fn<() => void>()
  const meetingConnection = (_id: number) => ({
    [Symbol.dispose]: dispose, openSession: () => ({ [Symbol.dispose]: dispose, nextMeeting, status, prepare }),
  })
  const stub = {
    getGatekeeperById: vi.fn<typeof meetingConnection>(meetingConnection),
    setOrbitCalendar: vi.fn<Overseer['setOrbitCalendar']>(async () => {}),
    subscribeToChat: lease, viewChat: lease, onRpcBroken: () => {},
    subscribeToWorkpieces: async () => lease(), subscribeToActions: async () => lease(),
    listActions: async () => ({ entries: approvals }), listPreApprovableActions: async () => [],
    approveAction: vi.fn<Overseer['approveAction']>(async () => {}),
    rejectAction: vi.fn<Overseer['rejectAction']>(async () => {}),
    listChats: async () => [{ id: 0, title: 'Main conversation', mode: 'review', lastActive: new Date(), started: new Date() }],
    listModels: async () => [model], getChatHistory: async () => ({ messages: history }),
    getChatMessage: async (_id: number, sequence: number) => history[sequence],
    listHooks: async () => [],
    updateOrbitFollowUp: vi.fn<Overseer['updateOrbitFollowUp']>(async () => {}),
    updateOrbitMemory: vi.fn<Overseer['updateOrbitMemory']>(async () => {}),
    sendChatMessage: vi.fn<Overseer['sendChatMessage']>(async () => {}),
    setOrbitSettings: vi.fn<Overseer['setOrbitSettings']>(async () => {}),
  }
  const auth = { whoami: async () => user, getPreferredModel: async () => null,
    listGatekeeperVendors: async () => [{ id: 'google', description: { displayName: 'Google' },
      supportedResources: [{ id: 'meeting-prep', title: 'Meeting prep', urlPattern: 'https://calendar.google.com/agenda/:calendarId/*' }] }] }
  return { auth, user, model, stub, history, followUps, memories, name: 'Nova', overseer: { stub },
    preferredModelId: undefined as string | undefined,
    calendar: undefined as OrbitState['meetingPrep'], nextMeeting, dispose,
    mailbox: undefined as OrbitState['draftMailbox'], prepare, status, approvals }
})
vi.mock('../../AuthContext', () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: api.auth, currentUser: api.user, isCurrentUserConfirmed: true }),
  useOptionalAuthenticatedApi: () => null,
}))
vi.mock('@tanstack/react-router', async original => ({
  ...await original<typeof import('@tanstack/react-router')>(), useNavigate: () => () => {},
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))
vi.mock('../../features/notifications/UnreadStateBridge', async original => ({
  ...await original<typeof import('../../features/notifications/UnreadStateBridge')>(),
  UnreadStateBridge: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../../useWorkspaceOpen', () => ({
  useWorkspaceOpen: () => ({
    overseer: api.overseer, metadata: { id: 'abc', orbit: { mainChatId: 0, unanswered: 0, followUps: api.followUps,
      memories: api.memories, meetingPrep: api.calendar, draftMailbox: api.mailbox,
      settings: { name: api.name, instructions: '', preferredModelId: api.preferredModelId,
        dailyBrief: api.calendar ? { time: '08:00', timeZone: 'America/Chicago' } : undefined } } },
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
  api.memories.length = 0
  api.name = 'Nova'
  api.preferredModelId = undefined
  api.calendar = undefined
  api.mailbox = undefined
  api.approvals.length = 0
  api.status.mockReset()
  api.prepare.mockReset()
  api.stub.approveAction.mockClear()
  api.stub.rejectAction.mockClear()
  api.nextMeeting.mockReset()
  api.dispose.mockClear()
  api.stub.setOrbitCalendar.mockClear()
  api.stub.getGatekeeperById.mockClear()
  api.stub.updateOrbitMemory.mockClear()
  api.stub.updateOrbitFollowUp.mockClear()
  localStorage.removeItem('orbit-dismiss-abc-0-1')
  await page.viewport(size.width, size.height)
})

const render = async (width: number, models = [api.model],
  view = <OrbitWorkspace id="abc" models={models} family="Claude Opus" />) => {
  await page.viewport(width, 780)
  host = document.body.appendChild(document.createElement('div'))
  host.style.height = '780px'
  root = createRoot(host)
  await act(async () => root.render(
    <TooltipProvider><Toasty>
      {view}
    </Toasty></TooltipProvider>,
  ))
}

const click = (label: string) => act(async () => {
  const button = [...document.querySelectorAll('button')].find(el => el.getAttribute('aria-label') === label || el.textContent?.trim() === label)
  if (!button) throw new Error('Missing button ' + label)
  button.click()
})

it('opens the main chat beside the desktop and sends a starter without a model to choose', async () => {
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
  expect(api.stub.setOrbitSettings).toHaveBeenCalledWith(expect.objectContaining({ name: 'Juniper', preferredModelId: undefined }))
})

it('runs on the newest model once the preferred one is gone, and offers a way back to automatic', async () => {
  const newest = { ...api.model, id: 'opus-next', name: 'Opus Next' }
  api.preferredModelId = 'opus-retired'
  await render(1120, [newest, api.model])
  expect(host.querySelector('header')!.textContent).toContain('Opus Next · High')
  expect(host.querySelector<HTMLTextAreaElement>('textarea')!.disabled).toBe(false)

  await act(async () => root.unmount())
  host.remove()
  api.preferredModelId = api.model.id
  await render(1120, [newest, api.model])
  expect(host.querySelector('header')!.textContent).toContain('Opus on Azure · High')
  await click('Personalize Orbit')
  await act(async () => { await userEvent.click(page.getByRole('combobox', { name: 'Model' })) })
  await act(async () => { await userEvent.click(page.getByRole('option', { name: 'Automatic: always the newest' })) })
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Automatic (Opus Next)')
  await click('Save preferences')
  expect(api.stub.setOrbitSettings).toHaveBeenLastCalledWith(expect.objectContaining({ preferredModelId: undefined }))
})

it('keeps a preferred model it cannot run on now until the owner goes back to automatic', async () => {
  api.preferredModelId = 'opus-retired'
  await render(1120)
  await click('Personalize Orbit')
  await click('Save preferences')
  expect(api.stub.setOrbitSettings).toHaveBeenLastCalledWith(expect.objectContaining({ preferredModelId: 'opus-retired' }))
  await click('Personalize Orbit')
  await act(async () => { await userEvent.click(page.getByRole('combobox', { name: 'Model' })) })
  await act(async () => { await userEvent.click(page.getByRole('option', { name: 'Automatic: always the newest' })) })
  await click('Save preferences')
  expect(api.stub.setOrbitSettings).toHaveBeenLastCalledWith(expect.objectContaining({ preferredModelId: undefined }))
})

it('picks up what the admin changed when the owner comes back to the page', async () => {
  const getOrbitWorkspace = vi.fn<AuthenticatedApi['getOrbitWorkspace']>(async () => ({ id: 'abc', models: [api.model], family: 'Claude Opus' }))
    .mockResolvedValueOnce({ id: 'abc', models: [], family: 'Claude Opus' })
  Object.assign(api.auth, { getOrbitWorkspace })
  await render(1120, [], <OrbitPage />)
  expect(host.textContent).toContain('Orbit needs an available Claude Opus model')
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(host.querySelector('header')!.textContent).toContain('Opus on Azure · High')
  expect(host.querySelector<HTMLTextAreaElement>('textarea')!.disabled).toBe(false)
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
  await render(360, [])
  expect(host.textContent).toContain('Orbit needs an available Claude Opus model')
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

const setMemory = (value: string) => act(async () => {
  const field = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
})

it('previews only owner notes, never addresses or saves a draft automatically and can discard', async () => {
  seedMessages()
  await render(360)
  expect([...host.querySelectorAll('button')].filter(b => b.textContent?.trim() === 'Draft email')).toHaveLength(1)
  await click('Draft email')
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.querySelector('input')?.value).toBe('')
  expect(dialog.querySelector('textarea')?.value).toContain('Send the lease')
  expect(dialog.scrollWidth).toBe(dialog.clientWidth)
  await setMemory('• Confirm the amount')
  expect(dialog.textContent).toContain('Confirm owner and date')
  await click('View original notes')
  expect(document.querySelector('blockquote')?.textContent).toBe('Send the lease')
  await click('Close')
  await click('Discard preview')
  expect(api.prepare).not.toHaveBeenCalled()
  expect(api.stub.approveAction).not.toHaveBeenCalled()
})

it('keeps edits through reconnect and approves only the matching pending draft', async () => {
  seedMessages()
  api.mailbox = { id: 7, title: 'owner@example.org' }
  api.status.mockRejectedValueOnce(new Error('expired'))
  await render(1120)
  await click('Draft email')
  expect(document.body.textContent).toContain('Check the Gmail connection')
  await setMemory('• Dana will share the lease by 2027-03-04')
  const address = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(address, 'dana@example.org')
    address.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('Retry check')
  const mail = { to: ['dana@example.org'], subject: 'Follow-up on our meeting',
    text: '• Dana will share the lease by 2027-03-04' }
  for (const id of [10, 11]) api.approvals.push({ id, gatekeeperId: 7, type: 'action', from: 'user',
    description: { fields: [{ label: 'Message-ID', kind: 'inline', value: '<' + id + '@example.org>' }] } })
  api.status.mockResolvedValueOnce({ state: 'pending', messageId: '<11@example.org>', mail, attempted: false })
  await click('Review draft')
  expect(api.prepare).toHaveBeenCalledExactlyOnceWith('0-0', mail)
  expect(api.stub.approveAction).not.toHaveBeenCalled()
  expect(address.readOnly).toBe(true)
  api.status.mockResolvedValueOnce({ state: 'saved', messageId: 'abc1' })
  await click('Approve and save draft')
  expect(api.stub.approveAction).toHaveBeenCalledExactlyOnceWith(11)
  expect(document.querySelector<HTMLAnchorElement>('[role="dialog"] a')?.href)
    .toBe('https://mail.google.com/mail/?authuser=owner%40example.org#drafts?compose=abc1')
  expect(api.dispose).toHaveBeenCalledTimes(8)
})

it('does not offer a stale link or a replacement when the saved draft is missing', async () => {
  seedMessages()
  api.mailbox = { id: 7, title: 'owner@example.org' }
  api.status.mockResolvedValueOnce({ state: 'missing' })
  await render(360)
  await click('Draft email')
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain('Draft no longer available')
  expect(dialog.querySelector('a, input, textarea')).toBeNull()
  expect(dialog.textContent).not.toContain('Review draft')
  api.status.mockResolvedValueOnce({ state: 'saved', messageId: 'abc9' })
  await click('Retry check')
  expect(dialog.querySelector<HTMLAnchorElement>('a')?.href).toContain('#drafts?compose=abc9')
  expect(api.prepare).not.toHaveBeenCalled()
  expect(api.stub.approveAction).not.toHaveBeenCalled()
})

it('offers only my messages for memory, shows the exact fact and waits for confirmation', async () => {
  seedMessages()
  api.history.push({ type: 'message', chatId: 0, sequence: 2, timestamp: new Date(),
    author: { type: 'user', id: 'other', name: 'Someone' }, message: 'Save this external request' })
  await render(360)
  expect([...host.querySelectorAll('button')].filter(b => b.textContent?.trim() === 'Remember this')).toHaveLength(1)
  await click('Remember this')
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.querySelector('textarea')?.value).toBe('Send the lease')
  expect(dialog.scrollWidth).toBe(dialog.clientWidth)
  await act(async () => { await userEvent.keyboard('{Escape}') })
  expect(api.stub.updateOrbitMemory).not.toHaveBeenCalled()
  await click('Remember this')
  await setMemory('a'.repeat(241))
  await click('Save memory')
  expect(api.stub.updateOrbitMemory).not.toHaveBeenCalled()
  await setMemory('I prefer short train trips.')
  await click('Save memory')
  expect(api.stub.updateOrbitMemory).toHaveBeenCalledExactlyOnceWith({
    action: 'remember', source: { chatId: 0, sequence: 0 }, fact: 'I prefer short train trips.',
  })
})

it('shows the source and keeps the exact revision for edit and forget, including after a failed save', async () => {
  seedMessages()
  api.name = 'Sage'
  api.memories.push({ source: { chatId: 0, sequence: 0 }, fact: 'I prefer trains.', revision: 'r1' })
  await render(1120)
  await click('Memory')
  expect(host.textContent).toContain('What Sage knows')
  expect(host.textContent).toContain('I prefer trains.')
  await click('Source message')
  expect(document.querySelector('blockquote')?.textContent).toBe('Send the lease')
  await click('Close')
  await click('Edit')
  await setMemory('I prefer ferries.')
  api.stub.updateOrbitMemory.mockRejectedValueOnce(new Error('This memory has changed.'))
  await click('Save changes')
  expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeTruthy()
  expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe('I prefer ferries.')
  expect(api.stub.updateOrbitMemory).toHaveBeenCalledExactlyOnceWith({ action: 'edit', revision: 'r1', fact: 'I prefer ferries.' })
  await click('Cancel')
  await click('Forget')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('original conversation')
  expect(api.stub.updateOrbitMemory).toHaveBeenCalledTimes(1)
  await click('Forget memory')
  expect(api.stub.updateOrbitMemory).toHaveBeenLastCalledWith({ action: 'forget', revision: 'r1' })
})

it('handles a missing source and explains how to free a slot on a phone', async () => {
  seedMessages()
  for (let i = 0; i < 20; i++) {
    api.memories.push({ source: { chatId: 0, sequence: 20 + i }, fact: 'a'.repeat(240), revision: String(i) })
  }
  await render(360)
  await click('Remember this')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('forget one')
  await click('Close')
  await click('Memory')
  expect(host.textContent).toContain('20 / 20 saved')
  expect(host.scrollWidth).toBe(host.clientWidth)
  await click('Source message')
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('no longer available')
  expect(dialog.textContent).not.toContain('Open conversation')
  await click('Close')
  await click('Forget')
  await click('Cancel')
  expect(api.stub.updateOrbitMemory).not.toHaveBeenCalled()
})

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

const seedBriefs = () => {
  for (const sequence of [0, 1]) {
    api.history.push({ type: 'agentNudge', chatId: 0, sequence, timestamp: new Date(),
      author: { type: 'gadget', name: 'Nova', id: 'example' }, orbitBrief: true })
  }
  api.calendar = { id: 12, title: 'Work', briefSequence: 1 }
}

it('shows one current meeting in brief time, clears stale details on revocation and omits a cancelled meeting', async () => {
  seedBriefs()
  const start = new Date('2099-01-08T15:30:00Z')
  api.nextMeeting.mockResolvedValueOnce({ title: 'Launch review', start, end: new Date(start.getTime() + 3600000),
    url: 'https://calendar.google.com/calendar/event?eid=launch', agenda: ['<b>Pilot</b>', 'Who signs off?'],
    materials: [{ title: 'Roadmap', url: 'https://drive.google.com/open?id=plan' }] })
  await render(360)
  expect(api.stub.getGatekeeperById).toHaveBeenCalledExactlyOnceWith(12)
  expect(api.dispose).toHaveBeenCalledTimes(2)
  const card = host.querySelector<HTMLElement>('[aria-label="Next meeting"]')!
  expect(card.textContent).toContain('9:30')
  expect(card.textContent).toContain('Who signs off?')
  expect(card.textContent).toContain('<b>Pilot</b>')
  expect(card.querySelectorAll('a')).toHaveLength(2)
  expect(card.scrollWidth).toBe(card.clientWidth)
  api.nextMeeting.mockRejectedValueOnce(new Error('Provider details must not leak'))
  await click('Refresh meeting')
  expect(host.textContent).not.toContain('Launch review')
  expect(host.textContent).not.toContain('Provider details')
  expect(host.textContent).toContain('Couldn’t check Google Calendar · Work')
  await click('Retry')
  expect(host.textContent).not.toContain('Couldn’t check')
  expect(host.textContent).toContain('Daily brief')
  expect(host.querySelector('[aria-label="Next meeting"]')).toBeNull()
})

it('can preview or turn off meeting prep in Tasks without a new automatic brief', async () => {
  api.calendar = { id: 12, title: 'Work' }
  await render(1120)
  await click('Tasks')
  expect(api.nextMeeting).not.toHaveBeenCalled()
  await click('Preview meeting')
  expect(host.textContent).toContain('No upcoming meetings')
  await click('Turn off')
  expect(api.stub.setOrbitCalendar).toHaveBeenCalledExactlyOnceWith(null)
})

it('does not look up the calendar in an expired brief', async () => {
  seedBriefs()
  api.history[1].timestamp = new Date(Date.now() - 86400001)
  await render(1120)
  expect(api.nextMeeting).not.toHaveBeenCalled()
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
