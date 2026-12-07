// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import { ADMIN_ACTIVITY_KINDS } from '@gadgets/workshop-shared/api'
import type {
  AdminActivityCounts, AdminActivityPerson, AdminActivityReport, AdminApi, AdminFormat,
} from '@gadgets/workshop-shared/api'

const { addToast } = vi.hoisted(() => ({
  addToast: vi.fn<(toast: { title: string; description?: string; variant: string }) => void>(),
}))

vi.mock('@cloudflare/kumo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cloudflare/kumo')>()),
  useKumoToastManager: () => ({ add: addToast }),
}))

import { AdminActivityPanel } from './AdminActivityPanel'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

const counts = (patch: Partial<AdminActivityCounts> = {}): AdminActivityCounts => ({
  ...Object.fromEntries(ADMIN_ACTIVITY_KINDS.map((kind) => [kind, 0])) as AdminActivityCounts,
  ...patch,
})

const ACCOUNT = 'a'.repeat(64)
const UNKNOWN = 'f'.repeat(64)
const LAST_ACTIVE = new Date('2026-12-07T10:00:00Z')

const ADA: AdminActivityPerson = {
  account: ACCOUNT,
  user: { id: 'ada@example.test', name: 'Ada Lovelace' },
  total: 9,
  counts: counts({ signIn: 1, workspaceCreated: 2, chatStarted: 1, messageSent: 3, gadgetCreated: 2 }),
  lastActive: LAST_ACTIVE,
}
const STRANGER: AdminActivityPerson = {
  account: UNKNOWN, total: 1, counts: counts({ accountCreated: 1 }), lastActive: LAST_ACTIVE,
}

const testReport = (patch: Partial<AdminActivityReport> = {}): AdminActivityReport => ({
  days: 30,
  activeUsers: 2,
  totals: counts({
    accountCreated: 1, signIn: 1, workspaceCreated: 2, chatStarted: 1, messageSent: 3, gadgetCreated: 4,
  }),
  byDay: [
    { day: '2026-12-06', activeUsers: 1, counts: counts({ messageSent: 1 }) },
    { day: '2026-12-07', activeUsers: 2, counts: counts({ accountCreated: 1, messageSent: 2, gadgetCreated: 4 }) },
  ],
  gadgetsByOutput: [{ output: 'workflow', count: 2 }, { output: null, count: 1 }, { output: 'custom-thing', count: 1 }],
  people: [ADA, STRANGER],
  ...patch,
})

const EMPTY_REPORT: AdminActivityReport = {
  days: 30, activeUsers: 0, totals: counts(), byDay: [], gadgetsByOutput: [], people: [],
}

const FORMATS = [{
  blueprintId: 'bp-workflow',
  blueprintTitle: 'Workflow',
  blueprintDescription: '',
  output: { id: 'workflow', noun: 'Workflow', plural: 'Workflows', icon: 'flowArrow' },
  enabled: true,
  agentHint: '',
}] as unknown as AdminFormat[]

const fakeAdmin = () => ({
  getActivityReport: vi.fn<AdminApi['getActivityReport']>(async () => testReport()),
})

const click = (element: HTMLElement) => act(async () => { element.click() })

const button = (name: string) => {
  const element = [...document.body.querySelectorAll('button')]
    .find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name)
  if (!element) throw new Error(`no button ${name}`)
  return element
}

// By keyboard, as the Audit tab's tests choose: the option turns Enter into a click it builds as a
// PointerEvent, which jsdom lacks, so the window has a stand-in while the choice is made.
const choose = async (select: HTMLElement, label: string) => {
  if (select.getAttribute('aria-expanded') !== 'true') await click(select)
  const list = document.getElementById(select.getAttribute('aria-controls') ?? '')
  const option = [...list?.querySelectorAll<HTMLElement>('[role="option"]') ?? []]
    .find((element) => element.textContent === label)
  if (!option) throw new Error(`no option ${label}`)
  const view: { PointerEvent?: typeof MouseEvent } = window
  const previous = view.PointerEvent
  view.PointerEvent = MouseEvent
  try {
    await act(async () => { option.focus() })
    await act(async () => {
      option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
  } finally {
    view.PointerEvent = previous
  }
}

// Each body row of the tables in `scope`, as its cells' text.
const rows = (scope: Element) => [...scope.querySelectorAll('tbody tr')]
  .map((row) => [...row.querySelectorAll('td')].map((cell) => cell.textContent?.trim()))

describe('AdminActivityPanel', () => {
  let container: HTMLDivElement
  let root: Root

  const render = async (admin = fakeAdmin(), formats: AdminFormat[] = FORMATS) => {
    await act(async () => {
      root.render(<AdminActivityPanel admin={admin as unknown as RpcStub<AdminApi>} formats={formats} />)
    })
    return admin
  }

  // The section a heading titles.
  const section = (title: string) => {
    const heading = [...container.querySelectorAll('h2, h3')].find((h) => h.textContent === title)
    if (!heading) throw new Error(`no section ${title}`)
    return heading.closest('section')!
  }

  // The summary's figures, by their terms.
  const figures = () => Object.fromEntries([...container.querySelectorAll('dl > div')]
    .map((figure) => [figure.querySelector('dt')?.textContent, figure.querySelector('dd')?.textContent]))

  // The select labelled `name`.
  const select = (name: string) => {
    const element = [...container.querySelectorAll<HTMLElement>('[role="combobox"]')]
      .find((combobox) => combobox.getAttribute('aria-label') === name)
    if (!element) throw new Error(`no select ${name}`)
    return element
  }

  beforeEach(() => {
    addToast.mockReset()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.body.innerHTML = ''
  })

  it('loads the last 30 days and shows the summary figures without hovering', async () => {
    const admin = await render()
    expect(admin.getActivityReport).toHaveBeenCalledWith({ days: 30 })
    expect(figures()).toEqual({
      'Active people': '2',
      'New accounts': '1',
      'Workspaces created': '2',
      'Chats started': '1',
      'Messages sent': '3',
      'Gadgets created': '4',
    })
  })

  it('describes the trend in words and lists every day’s figures, newest first', async () => {
    await render()
    const trend = section('Daily trend')
    expect(trend.querySelector('figcaption')?.textContent).toBe(
      'Active people per UTC day, from Dec 6 to Dec 7. The most was 2, on Dec 7.')
    // The bars are drawing alone, hidden from assistive technology.
    expect(trend.querySelector('figure > [aria-hidden="true"]')).not.toBeNull()
    await click(button('Daily figures'))
    expect(rows(trend)).toEqual([
      ['Dec 7', '2', '0', '0', '0', '2', '4'],
      ['Dec 6', '1', '0', '0', '0', '1', '0'],
    ])
  })

  it('draws the series chosen', async () => {
    await render()
    const trend = section('Daily trend')
    await choose(select('Show'), 'Messages sent')
    expect(trend.querySelector('figcaption')?.textContent).toBe(
      'Messages sent per UTC day, from Dec 6 to Dec 7. The most was 2, on Dec 7.')
  })

  it('names what was created as the deployment names its formats', async () => {
    await render()
    expect(rows(section('What was created'))).toEqual([
      ['Workflows', '2', '50%'],
      ['Apps', '1', '25%'],
      ['custom-thing', '1', '25%'],
    ])
  })

  it('counts the formats the report does not list as other formats', async () => {
    await render(Object.assign(fakeAdmin(), {
      getActivityReport: vi.fn<AdminApi['getActivityReport']>(async () =>
        testReport({ totals: counts({ gadgetCreated: 6 }), gadgetsByOutput: [{ output: null, count: 4 }] })),
    }))
    expect(rows(section('What was created'))).toEqual([['Apps', '4', '67%'], ['Other formats', '2', '']])
  })

  it('lists every kind of activity', async () => {
    await render()
    expect(rows(section('All activity'))).toHaveLength(ADMIN_ACTIVITY_KINDS.length)
  })

  it('lists people most active first, naming one the directory does not know by account', async () => {
    await render()
    const [ada, stranger] = rows(section('People'))
    expect(ada!.slice(0, 7)).toEqual(['Ada Lovelaceada@example.test', '1', '2', '1', '3', '2', '9'])
    expect(stranger![0]).toBe(`Not yet in the directory${UNKNOWN}`)
    expect(section('People').textContent).toContain('2 people active in the last 30 days')
  })

  it('loads the next page of people, then drops Load more', async () => {
    const admin = fakeAdmin()
    admin.getActivityReport
      .mockResolvedValueOnce(testReport({ people: [ADA], nextCursor: `9:${ACCOUNT}` }))
      .mockResolvedValueOnce(testReport({ people: [STRANGER] }))
    await render(admin)
    expect(rows(section('People'))).toHaveLength(1)
    await click(button('Load more people'))
    expect(admin.getActivityReport).toHaveBeenLastCalledWith({ days: 30, cursor: `9:${ACCOUNT}` })
    expect(rows(section('People'))).toHaveLength(2)
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Load more people'))
      .toBe(false)
  })

  it('asks for the range chosen', async () => {
    const admin = await render()
    admin.getActivityReport.mockResolvedValueOnce(testReport({ days: 7 }))
    await choose(select('Range'), 'Last 7 days')
    expect(admin.getActivityReport).toHaveBeenLastCalledWith({ days: 7 })
    expect(section('People').textContent).toContain('in the last 7 days')
  })

  it('says that counting starts when the report was deployed when nothing is counted', async () => {
    await render(Object.assign(fakeAdmin(), {
      getActivityReport: vi.fn<AdminApi['getActivityReport']>(async () => EMPTY_REPORT),
    }))
    expect(container.textContent).toContain('No activity in the last 30 days')
    expect(container.textContent).toContain('Activity is counted from the day this report was deployed')
    expect(container.querySelector('dl')).toBeNull()
  })

  it('shows a load that fails, and loads again on Retry', async () => {
    const admin = fakeAdmin()
    admin.getActivityReport.mockRejectedValueOnce(new Error('directory unavailable'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await render(admin)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Couldn’t load the activity report.')
    await click(button('Retry'))
    expect(admin.getActivityReport).toHaveBeenCalledTimes(2)
    expect(figures()['Active people']).toBe('2')
  })

  it('keeps the report shown, marked busy, until a refresh answers', async () => {
    const admin = await render()
    const pending = deferred<AdminActivityReport>()
    admin.getActivityReport.mockReturnValueOnce(pending.promise)
    await click(button('Refresh'))
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(figures()['Active people']).toBe('2')
    await act(async () => pending.resolve(testReport({ activeUsers: 5 })))
    expect(container.querySelector('[aria-busy="true"]')).toBeNull()
    expect(figures()['Active people']).toBe('5')
  })
})
