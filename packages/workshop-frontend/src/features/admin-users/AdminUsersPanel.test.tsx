// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import { MAX_ADMIN_ACCESS_REASON_LENGTH } from '@gadgets/workshop-shared/api'
import type { AdminApi, AdminUserPage, AdminUserRecord } from '@gadgets/workshop-shared/api'
import { formatFullTimestamp } from '../../utils/formatTimestamp'

const { addToast } = vi.hoisted(() => ({
  addToast: vi.fn<(toast: { title: string; description?: string; variant: string }) => void>(),
}))

vi.mock('@cloudflare/kumo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cloudflare/kumo')>()),
  useKumoToastManager: () => ({ add: addToast }),
}))

import { AdminUsersPanel } from './AdminUsersPanel'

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

const LAST_LOGIN = new Date('2026-10-21T09:15:00Z')

const user = (patch: Partial<AdminUserRecord> & { id: string }): AdminUserRecord => ({
  name: '',
  isAdmin: false,
  ...patch,
})

const ADA = user({ id: 'ada@example.test', name: 'Ada', lastLogin: LAST_LOGIN })
const GRACE = user({ id: 'grace', name: 'Grace', isAdmin: true })
const LINUS = user({ id: 'linus@example.test', name: 'Linus', blocked: true })

const testPage = (users: AdminUserRecord[] = [ADA, GRACE, LINUS], nextCursor?: string): AdminUserPage =>
  nextCursor === undefined ? { users } : { users, nextCursor }

const fakeAdmin = () => ({
  listUsers: vi.fn<AdminApi['listUsers']>(async () => testPage()),
  signOutUser: vi.fn<AdminApi['signOutUser']>(async () => {}),
  setUserBlocked: vi.fn<AdminApi['setUserBlocked']>(async () => {}),
})

// Sets a field's value as typing does, so that React sees the change.
const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
  element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
})

const click = (element: HTMLElement) => act(async () => { element.click() })

const findButton = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll('button')]
    .find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name)

const button = (name: string) => {
  const element = findButton(document.body, name)
  if (!element) throw new Error(`no button ${name}`)
  return element
}

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]')

const reasonField = () => {
  const field = dialog()?.querySelector('textarea')
  if (!field) throw new Error('no reason field')
  return field
}

const confirmButton = (name: string) => {
  const element = findButton(dialog()!, name)
  if (!element) throw new Error(`no confirm button ${name}`)
  return element
}

describe('AdminUsersPanel', () => {
  let container: HTMLDivElement
  let root: Root

  const render = async (admin = fakeAdmin(), selfId?: string) => {
    await act(async () => {
      root.render(<AdminUsersPanel admin={admin as unknown as RpcStub<AdminApi>} selfId={selfId} />)
    })
    return admin
  }

  // The listed users' rows, each as its cells' text.
  const rows = () => [...container.querySelectorAll('tbody tr')]
  const rowOf = (name: string) => {
    const row = rows().find((element) => element.querySelector('td')?.textContent?.startsWith(name))
    if (!row) throw new Error(`no row for ${name}`)
    return row as HTMLElement
  }
  const statusOf = (name: string) => rowOf(name).querySelectorAll('td')[2].textContent

  const searchFor = async (text: string) => {
    const field = container.querySelector<HTMLInputElement>('form[role="search"] input')!
    await type(field, text)
    await act(async () => {
      field.form!.requestSubmit()
    })
  }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    document.body.innerHTML = ''
    addToast.mockReset()
    vi.restoreAllMocks()
  })

  describe('the list', () => {
    it('loads everyone’s first page', async () => {
      const { listUsers } = await render()

      expect(listUsers).toHaveBeenCalledExactlyOnceWith({})
    })

    it('shows each user’s name, id and last sign-in, marking admins and blocked accounts', async () => {
      await render()

      expect(rows().map((row) => [...row.querySelectorAll('td')].slice(0, 3).map((cell) => cell.textContent)))
        .toEqual([
          ['Adaada@example.test', formatFullTimestamp(LAST_LOGIN), ''],
          ['Gracegrace', '—Not recorded', 'Admin'],
          ['Linuslinus@example.test', '—Not recorded', 'Blocked'],
        ])
    })

    it('names a user with no display name by their id', async () => {
      await render({ ...fakeAdmin(), listUsers: vi.fn<AdminApi['listUsers']>(async () => testPage([user({ id: 'nameless' })])) })

      expect(rows()[0].querySelector('td')?.textContent).toBe('nameless')
      expect(findButton(container, 'Block nameless')).toBeDefined()
    })

    it('searches by what was typed, trimmed, once it is submitted', async () => {
      const admin = await render()
      admin.listUsers.mockResolvedValueOnce(testPage([ADA]))

      await searchFor('  ada ')

      expect(admin.listUsers).toHaveBeenLastCalledWith({ query: 'ada' })
      expect(rows()).toHaveLength(1)
      expect(rowOf('Ada')).toBeDefined()
    })

    it('says when no user matches the search, and when no user is listed', async () => {
      const admin = await render({ ...fakeAdmin(), listUsers: vi.fn<AdminApi['listUsers']>(async () => testPage([])) })
      expect(container.textContent).toContain('No users are listed yet.')

      await searchFor('zed')

      expect(admin.listUsers).toHaveBeenLastCalledWith({ query: 'zed' })
      expect(container.textContent).toContain('No user matches “zed”.')
    })

    it('loads the next page by its cursor, under the same search, and appends it', async () => {
      const admin = fakeAdmin()
      admin.listUsers
        .mockResolvedValueOnce(testPage())
        .mockResolvedValueOnce(testPage([ADA], 'cursor-1'))
        .mockResolvedValueOnce(testPage([GRACE], 'cursor-2'))
        .mockResolvedValueOnce(testPage([LINUS]))
      await render(admin)
      await searchFor('a')

      await click(button('Load more'))
      expect(admin.listUsers).toHaveBeenLastCalledWith({ query: 'a', cursor: 'cursor-1' })
      expect(rows().map((row) => row.querySelector('td')?.firstElementChild?.textContent)).toEqual(['Ada', 'Grace'])

      await click(button('Load more'))
      expect(admin.listUsers).toHaveBeenLastCalledWith({ query: 'a', cursor: 'cursor-2' })
      expect(rows().map((row) => row.querySelector('td')?.firstElementChild?.textContent))
        .toEqual(['Ada', 'Grace', 'Linus'])
      expect(findButton(container, 'Load more')).toBeUndefined()
    })

    it('gives focus to the first user the last page added, once Load more is gone', async () => {
      const admin = fakeAdmin()
      admin.listUsers
        .mockResolvedValueOnce(testPage([ADA], 'cursor-1'))
        .mockResolvedValueOnce(testPage([GRACE]))
      await render(admin)

      const more = button('Load more')
      more.focus()
      await click(more)

      expect(document.activeElement).toBe(findButton(rowOf('Grace'), 'Sign out everywhere: Grace'))
    })

    it('drops a next page that a search has since replaced', async () => {
      const admin = fakeAdmin()
      const next = deferred<AdminUserPage>()
      admin.listUsers
        .mockResolvedValueOnce(testPage([ADA], 'cursor-1'))
        .mockReturnValueOnce(next.promise as ReturnType<AdminApi['listUsers']>)
        .mockResolvedValueOnce(testPage([LINUS]))
      await render(admin)

      await click(button('Load more'))
      await searchFor('linus')
      await act(async () => next.resolve(testPage([GRACE])))

      expect(rows().map((row) => row.querySelector('td')?.firstElementChild?.textContent)).toEqual(['Linus'])
    })

    it('keeps a later Load more loading, and quiet, when one a search replaced fails', async () => {
      const admin = fakeAdmin()
      const replaced = deferred<AdminUserPage>()
      const later = deferred<AdminUserPage>()
      admin.listUsers
        .mockResolvedValueOnce(testPage([ADA], 'cursor-1'))
        .mockReturnValueOnce(replaced.promise as ReturnType<AdminApi['listUsers']>)
        .mockResolvedValueOnce(testPage([LINUS], 'cursor-2'))
        .mockReturnValueOnce(later.promise as ReturnType<AdminApi['listUsers']>)
      await render(admin)

      await click(button('Load more'))
      await searchFor('linus')
      await click(button('Load more'))
      await act(async () => replaced.reject(new Error('gone')))

      // The search's own next page is still on its way: no second one can be asked for.
      expect(addToast).not.toHaveBeenCalled()
      expect(button('Load more').disabled).toBe(true)
      expect(admin.listUsers).toHaveBeenCalledTimes(4)

      await act(async () => later.resolve(testPage([GRACE])))
      expect(rows().map((row) => row.querySelector('td')?.firstElementChild?.textContent))
        .toEqual(['Linus', 'Grace'])
    })

    it('offers no action on a user while the list is loading again', async () => {
      const admin = fakeAdmin()
      const reloaded = deferred<AdminUserPage>()
      admin.listUsers
        .mockResolvedValueOnce(testPage())
        .mockReturnValueOnce(reloaded.promise as ReturnType<AdminApi['listUsers']>)
      await render(admin)

      // What is shown may be about to be replaced by what the server held before an action.
      await click(button('Refresh'))
      expect(button('Block Ada').disabled).toBe(true)
      expect(button('Unblock Linus').disabled).toBe(true)
      expect(button('Sign out everywhere: Ada').disabled).toBe(true)

      await act(async () => reloaded.resolve(testPage()))
      expect(button('Block Ada').disabled).toBe(false)
    })

    it('offers Retry after a failed load, which recovers', async () => {
      const admin = fakeAdmin()
      admin.listUsers.mockRejectedValueOnce(new Error('directory down'))
      await render(admin)

      expect(container.querySelector('[role="alert"]')?.textContent).toBe('Couldn’t load the users.')
      await click(button('Retry'))

      expect(container.querySelector('[role="alert"]')).toBeNull()
      expect(rows()).toHaveLength(3)
    })
  })

  describe('signing a user out', () => {
    it('says what it does, and asks for a reason before it can be confirmed', async () => {
      await render()

      await click(button('Sign out everywhere: Ada'))

      expect(dialog()?.textContent).toContain('Sign Ada out everywhere?')
      expect(dialog()?.textContent).toContain(
        'Ends every session of this account, in browsers and apps, and closes its open connections. They can sign in again.')
      expect(confirmButton('Sign out everywhere').disabled).toBe(true)
      await type(reasonField(), '   ')
      expect(confirmButton('Sign out everywhere').disabled).toBe(true)
      await type(reasonField(), 'Lost laptop')
      expect(confirmButton('Sign out everywhere').disabled).toBe(false)
    })

    it('refuses a reason longer than the server takes, counting it trimmed', async () => {
      await render()
      await click(button('Sign out everywhere: Ada'))

      await type(reasonField(), ` ${'x'.repeat(MAX_ADMIN_ACCESS_REASON_LENGTH)} `)
      expect(confirmButton('Sign out everywhere').disabled).toBe(false)

      await type(reasonField(), 'x'.repeat(MAX_ADMIN_ACCESS_REASON_LENGTH + 1))
      expect(confirmButton('Sign out everywhere').disabled).toBe(true)
      expect(dialog()?.textContent).toContain(`Shorten the reason to ${MAX_ADMIN_ACCESS_REASON_LENGTH} characters`)
    })

    it('signs the user out with the trimmed reason, says so, and closes', async () => {
      const { signOutUser, setUserBlocked } = await render()
      await click(button('Sign out everywhere: Ada'))
      await type(reasonField(), '  Lost laptop \n')

      await click(confirmButton('Sign out everywhere'))

      expect(signOutUser).toHaveBeenCalledExactlyOnceWith('ada@example.test', 'Lost laptop')
      expect(setUserBlocked).not.toHaveBeenCalled()
      expect(addToast).toHaveBeenCalledExactlyOnceWith({ title: 'Ada is signed out everywhere', variant: 'success' })
      expect(dialog()).toBeNull()
      expect(statusOf('Ada')).toBe('')
    })

    it('says the outcome is unconfirmed when an admin’s own sign-out closes the connection', async () => {
      const admin = fakeAdmin()
      admin.signOutUser.mockRejectedValue(new Error('Peer closed WebSocket'))
      await render(admin, GRACE.id)

      // Their own sign-out closes the connection it was asked on, as a lost connection would.
      await click(button('Sign out everywhere: Grace'))
      await type(reasonField(), 'Lost laptop')
      await click(confirmButton('Sign out everywhere'))
      expect(addToast).not.toHaveBeenCalled()
      expect(dialog()?.textContent).toContain('The Audit tab shows whether it was recorded.')
    })

    it('says nothing of a Load more that fails after the panel is gone', async () => {
      const admin = fakeAdmin()
      const next = deferred<AdminUserPage>()
      admin.listUsers
        .mockResolvedValueOnce(testPage([ADA], 'cursor-1'))
        .mockReturnValueOnce(next.promise as ReturnType<AdminApi['listUsers']>)
      await render(admin)
      await click(button('Load more'))

      await act(async () => root.render(null))
      await act(async () => next.reject(new Error('gone')))

      expect(addToast).not.toHaveBeenCalled()
    })

    it('starts again from an empty reason when opened again after Cancel', async () => {
      await render()
      await click(button('Sign out everywhere: Ada'))
      await type(reasonField(), 'Lost laptop')

      await click(button('Cancel'))
      expect(dialog()).toBeNull()
      await click(button('Sign out everywhere: Ada'))

      expect(reasonField().value).toBe('')
    })
  })

  describe('blocking', () => {
    it('says what it does, blocks with the trimmed reason, and marks the user blocked', async () => {
      const { setUserBlocked } = await render()
      await click(button('Block Ada'))

      expect(dialog()?.textContent).toContain('Block Ada?')
      expect(dialog()?.textContent).toContain(
        'Signs this account out everywhere and refuses every sign-in until it is unblocked. Scheduled ' +
        'tasks and running agents of the account carry on.')
      expect(confirmButton('Block').disabled).toBe(true)
      await type(reasonField(), ' Compromised account ')
      await click(confirmButton('Block'))

      expect(setUserBlocked).toHaveBeenCalledExactlyOnceWith('ada@example.test', true, 'Compromised account')
      expect(addToast).toHaveBeenCalledExactlyOnceWith({ title: 'Ada is blocked', variant: 'success' })
      expect(dialog()).toBeNull()
      expect(statusOf('Ada')).toBe('Blocked')
      expect(findButton(rowOf('Ada'), 'Unblock Ada')).toBeDefined()
      expect(findButton(rowOf('Ada'), 'Block Ada')).toBeUndefined()
    })

    it('unblocks with the trimmed reason, and offers Block again', async () => {
      const { setUserBlocked } = await render()
      await click(button('Unblock Linus'))

      expect(dialog()?.textContent).toContain('Unblock Linus?')
      expect(dialog()?.textContent).toContain('Lets this account sign in again. Sessions that were ended stay ended.')
      await type(reasonField(), 'Resolved ')
      await click(confirmButton('Unblock'))

      expect(setUserBlocked).toHaveBeenCalledExactlyOnceWith('linus@example.test', false, 'Resolved')
      expect(addToast).toHaveBeenCalledExactlyOnceWith({ title: 'Linus is unblocked', variant: 'success' })
      expect(statusOf('Linus')).toBe('')
      expect(findButton(rowOf('Linus'), 'Block Linus')).toBeDefined()
    })

    it('shows the server’s refusal and stays open, changing nothing', async () => {
      const admin = fakeAdmin()
      admin.setUserBlocked.mockRejectedValueOnce(new Error('An admin cannot be blocked'))
      await render(admin)
      await click(button('Block Ada'))
      await type(reasonField(), 'Compromised account')

      await click(confirmButton('Block'))

      expect(dialog()?.querySelector('[role="alert"]')?.textContent)
        .toBe('Couldn’t block AdaAn admin cannot be blocked')
      expect(reasonField().value).toBe('Compromised account')
      expect(confirmButton('Block').disabled).toBe(false)
      expect(addToast).not.toHaveBeenCalled()
      expect(statusOf('Ada')).toBe('')
    })

    it('is not offered for a deployment admin, who can still be signed out', async () => {
      await render()

      const row = rowOf('Grace')
      expect(findButton(row, 'Block Grace')).toBeUndefined()
      expect(row.textContent).toContain('Admins can’t be blocked')
      expect(findButton(row, 'Sign out everywhere: Grace')).toBeDefined()
    })

    it('offers Unblock for an admin whose account is blocked', async () => {
      await render({
        ...fakeAdmin(),
        listUsers: vi.fn<AdminApi['listUsers']>(async () => testPage([user({ id: 'root', name: 'Root', isAdmin: true, blocked: true })])),
      })

      expect(statusOf('Root')).toBe('AdminBlocked')
      expect(findButton(rowOf('Root'), 'Unblock Root')).toBeDefined()
    })
  })
})
