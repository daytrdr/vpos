// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AuthVendorInfo, LoginAttempt, PublicApi } from '@gadgets/workshop-shared/api'
import { HANDOFF_KEY } from '../../connectHandoff'
import { NATIVE_AUTH_EVENT, NATIVE_AUTH_KEY } from '../../features/native-app/authPopup'
import OAuthButtons from './OAuthButtons'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const VENDORS: AuthVendorInfo[] = [{ vendorId: 'github', displayName: 'GitHub' }]
const NONCE = 'b'.repeat(64)
const URL = 'https://workshop.example/gatekeeper/example/login'
const TICKET = 'c'.repeat(64)
const TOKEN = 'alice@example.com:secret'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => { resolve = next })
  return { promise, resolve }
}

// Lets pending promises and React flush.
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
// One receive() poll tick.
const tick = () => act(() => vi.advanceTimersByTimeAsync(1000))

describe('OAuthButtons', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined
  const receive = vi.fn<() => Promise<string | null>>()
  const attempt = { receive, [Symbol.dispose]() {} } as unknown as RpcStub<LoginAttempt>
  const confirmLogin = vi.fn<(ticket: string, nonce: string) => Promise<void>>()
  const rpcStub = {
    startGatekeeperLogin: async () => ({ url: URL, nonce: NONCE, attempt }),
    confirmLogin,
  } as unknown as RpcStub<PublicApi>

  function mount(stub: RpcStub<PublicApi> = rpcStub, onSuccess = vi.fn<() => void>(), returnTo?: string) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => root!.render(
      <OAuthButtons rpcStub={stub} vendors={VENDORS} returnTo={returnTo} onSuccess={onSuccess} />))
    return onSuccess
  }

  // A browser tab on a Workshop page, with the navigations a test may watch.
  function browserTab() {
    const tab = {
      origin: 'https://workshop.example', href: 'https://workshop.example/workspace/7?tab=files#notes',
      assign: vi.fn<(url: string) => void>(), reload: vi.fn<() => void>(),
    }
    vi.stubGlobal('location', tab)
    return tab
  }

  // A native app, which signs in through the system browser. `returnTicket` is that browser coming
  // back with the ticket of the flow opened last, which the app confirms; the browser then reports
  // closed.
  function nativeApp() {
    const authentication = { open: vi.fn<(id: string, url: string) => void>(), close: vi.fn<(id: string) => void>() }
    vi.stubGlobal('cloudflareOSNative', {
      version: 1, isAvailable: () => true, loginReady: vi.fn<() => void>(), returnToInstalls: vi.fn<() => void>(), authentication,
    })
    const returnTicket = () => act(async () => {
      const id = authentication.open.mock.calls.at(-1)![0]
      window.dispatchEvent(new CustomEvent(NATIVE_AUTH_EVENT, { detail: { id, ticket: TICKET } }))
    })
    return { authentication, returnTicket }
  }

  const button = () => container!.querySelector('button')!
  const clickSignIn = () => act(async () => { button().click() })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('location', { origin: 'https://workshop.example' })
    confirmLogin.mockResolvedValue(undefined)
  })

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    receive.mockReset()
    confirmLogin.mockReset()
    localStorage.clear()
    sessionStorage.clear()
  })

  it('names its provider, or the site when it is the only way in', () => {
    const render = (vendors: AuthVendorInfo[], siteName?: string) => {
      act(() => root?.unmount())
      container?.remove()
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      act(() => root!.render(<OAuthButtons rpcStub={rpcStub} vendors={vendors} siteName={siteName} />))
      return [...container.querySelectorAll('button')].map((each) => ({
        label: each.textContent, logo: each.querySelector('img') !== null,
      }))
    }
    const logo = { url: 'https://workshop.example/logo.png' } as AuthVendorInfo['logo']
    const github: AuthVendorInfo = { vendorId: 'github', displayName: 'GitHub', logo }
    const google: AuthVendorInfo = { vendorId: 'google', displayName: 'Google', logo }

    expect(render([github])).toEqual([{ label: 'Continue with GitHub', logo: true }])
    // The only way in is the site's own sign-in: no provider's name or mark on it.
    expect(render([github], 'Acme')).toEqual([{ label: 'Sign in to Acme', logo: false }])
    // Two still have to be told apart.
    expect(render([github, google], 'Acme')).toEqual([
      { label: 'Continue with GitHub', logo: true },
      { label: 'Continue with Google', logo: true },
    ])
  })

  it('takes the tab to the provider, leaving the nonce and the way back in its own storage', async () => {
    const tab = browserTab()
    const open = vi.spyOn(window, 'open')
    const dispose = vi.fn<() => void>()
    const stub = { startGatekeeperLogin: async () => ({ url: URL, nonce: NONCE,
      attempt: { receive, [Symbol.dispose]: dispose } }) } as unknown as RpcStub<PublicApi>
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    mount(stub)

    await clickSignIn()
    await settle()

    expect(JSON.parse(sessionStorage.getItem(HANDOFF_KEY)!)).toEqual({
      kind: 'login', nonce: NONCE, returnTo: 'https://workshop.example/workspace/7?tab=files#notes',
    })
    expect(tab.assign).toHaveBeenCalledExactlyOnceWith(URL)
    // The nonce is in place before the tab leaves.
    expect(setItem.mock.invocationCallOrder[0]).toBeLessThan(tab.assign.mock.invocationCallOrder[0])
    // No popup for a browser to block, and nothing left polling on a page that is going away.
    expect(open).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledOnce()
    await tick()
    expect(receive).not.toHaveBeenCalled()
    expect(button().disabled).toBe(true)
  })

  it('comes back to the page it is told to', async () => {
    browserTab()
    mount(rpcStub, undefined, '/?cfos_native_state=abc')

    await clickSignIn()
    await settle()

    expect(JSON.parse(sessionStorage.getItem(HANDOFF_KEY)!).returnTo).toBe('/?cfos_native_state=abc')
  })

  it('drops a stale native relay record, which would divert the handoff', async () => {
    browserTab()
    sessionStorage.setItem(NATIVE_AUTH_KEY, JSON.stringify({ id: 'd'.repeat(64), expiresAt: Date.now() + 60_000 }))
    mount()

    await clickSignIn()
    await settle()

    expect(sessionStorage.getItem(NATIVE_AUTH_KEY)).toBeNull()
  })

  it('stays, and says why, when the browser refuses to store the nonce', async () => {
    const tab = browserTab()
    const dispose = vi.fn<() => void>()
    const stub = { startGatekeeperLogin: async () => ({ url: URL, nonce: NONCE,
      attempt: { receive, [Symbol.dispose]: dispose } }) } as unknown as RpcStub<PublicApi>
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    mount(stub)

    await clickSignIn()
    await settle()

    expect(tab.assign).not.toHaveBeenCalled()
    expect(container!.textContent).toContain('blocks site data')
    expect(button().disabled).toBe(false)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('starts over when going back restores the page it left', async () => {
    // Back from the provider can bring this page out of the back-forward cache exactly as it was
    // left: button pending, connection closed.
    const tab = browserTab()
    mount()
    const restore = (persisted: boolean) =>
      act(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted })) })

    restore(true)
    expect(tab.reload).not.toHaveBeenCalled()

    await clickSignIn()
    await settle()
    restore(false)
    expect(tab.reload).not.toHaveBeenCalled()
    restore(true)
    expect(tab.reload).toHaveBeenCalledOnce()
  })

  it('goes nowhere if it was unmounted while the sign-in was starting', async () => {
    const tab = browserTab()
    const start = deferred<{ url: string; nonce: string; attempt: RpcStub<LoginAttempt> }>()
    const dispose = vi.fn<() => void>()
    const stub = {
      startGatekeeperLogin: () => start.promise,
    } as unknown as RpcStub<PublicApi>
    mount(stub)

    await clickSignIn()
    act(() => root?.unmount())
    root = undefined
    start.resolve({
      url: URL,
      nonce: NONCE,
      attempt: { receive, [Symbol.dispose]: dispose } as unknown as RpcStub<LoginAttempt>,
    })
    await settle()

    expect(tab.assign).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(HANDOFF_KEY)).toBeNull()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('confirms a native sign-in using the original nonce and receives the token only in-app', async () => {
    const { authentication, returnTicket } = nativeApp()
    const tab = { origin: 'https://workshop.example', assign: vi.fn<(url: string) => void>() }
    vi.stubGlobal('location', tab)
    const open = vi.spyOn(window, 'open')
    receive.mockResolvedValue(null)
    const onSuccess = mount()
    await clickSignIn()
    await settle()
    // The system browser runs the flow: this page neither leaves nor opens a window, and neither
    // the URL it hands over nor its own storage carries the nonce.
    expect(open).not.toHaveBeenCalled()
    expect(tab.assign).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(HANDOFF_KEY)).toBeNull()
    expect(decodeURIComponent(authentication.open.mock.calls[0][1])).not.toContain(NONCE)
    expect(button().disabled).toBe(true)

    await returnTicket()
    expect(confirmLogin).toHaveBeenCalledExactlyOnceWith(TICKET, NONCE)
    expect(localStorage.getItem('authToken')).toBeNull()
    // The browser has closed with the token still to come: not a cancellation, so the buttons come
    // back while the poll goes on.
    await tick()
    expect(button().disabled).toBe(false)
    expect(container!.textContent).not.toMatch(/cancelled|Could not/)

    receive.mockResolvedValue(TOKEN)
    await tick()
    expect(localStorage.getItem('authToken')).toBe(TOKEN)
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it('stops polling and restores the sign-in buttons when the native browser is cancelled', async () => {
    const { authentication } = nativeApp()
    receive.mockResolvedValue(null)
    mount()
    await clickSignIn()
    const id = authentication.open.mock.calls[0][0]
    await act(async () => window.dispatchEvent(new CustomEvent(NATIVE_AUTH_EVENT, { detail: { id } })))
    await tick()
    expect(receive).not.toHaveBeenCalled()
    expect(button().disabled).toBe(false)
    expect(container!.textContent).toContain('Authentication was cancelled')
  })

  it('lets the user cancel a native tab that never reports its dismissal', async () => {
    const { authentication } = nativeApp()
    const dispose = vi.fn<() => void>()
    receive.mockResolvedValue(null)
    const stub = { startGatekeeperLogin: async () => ({ url: URL, nonce: NONCE,
      attempt: { receive, [Symbol.dispose]: dispose } }) } as unknown as RpcStub<PublicApi>
    mount(stub)
    await clickSignIn()
    await settle()
    const cancel = Array.from(container!.querySelectorAll('button')).find(b => b.textContent === 'Cancel sign-in')!
    expect(cancel).toBeDefined()
    await act(async () => cancel.click())
    await tick()
    expect(dispose).toHaveBeenCalledOnce()
    expect(authentication.close).toHaveBeenCalledOnce()
    expect(receive).not.toHaveBeenCalled()
    expect(button().disabled).toBe(false)
    expect(container!.textContent).not.toContain('Authentication was cancelled')
  })

  it('keeps the button pending while receive() answers null', async () => {
    nativeApp()
    receive.mockResolvedValue(null)
    const onSuccess = mount()

    await clickSignIn()
    await settle()
    await tick()
    await tick()

    expect(receive).toHaveBeenCalledTimes(2)
    expect(button().disabled).toBe(true)
    expect(localStorage.getItem('authToken')).toBeNull()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('stores the token receive() releases, closes the native browser and stops polling', async () => {
    const { authentication } = nativeApp()
    receive.mockResolvedValueOnce(null).mockResolvedValueOnce(TOKEN)
    const onSuccess = mount()

    await clickSignIn()
    await settle()
    await tick()
    expect(onSuccess).not.toHaveBeenCalled()
    await tick()

    expect(localStorage.getItem('authToken')).toBe(TOKEN)
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(authentication.close).toHaveBeenCalledOnce()
    await tick()
    await tick()
    expect(receive).toHaveBeenCalledTimes(2)
  })

  it('shows the failure and hands the buttons back when receive() rejects', async () => {
    nativeApp()
    receive.mockRejectedValue(new Error('This sign-in attempt has expired.'))
    const onSuccess = mount()

    await clickSignIn()
    await settle()
    await tick()

    expect(container!.textContent).toContain('This sign-in attempt has expired.')
    expect(button().disabled).toBe(false)
    expect(onSuccess).not.toHaveBeenCalled()
    await tick()
    expect(receive).toHaveBeenCalledOnce()
  })

  it('tears down the first attempt when a second sign-in starts after its browser closed', async () => {
    // The buttons come back while the first attempt still polls, so a second click is the natural
    // next move; only the newest attempt may then be listening, or the abandoned one could land a
    // token behind the user's back.
    const { authentication, returnTicket } = nativeApp()
    const receiveFirst = vi.fn<() => Promise<string | null>>().mockResolvedValue(null)
    const receiveSecond = vi.fn<() => Promise<string | null>>().mockResolvedValue(null)
    const disposeFirst = vi.fn<() => void>()
    const attempts = [
      { receive: receiveFirst, [Symbol.dispose]: disposeFirst },
      { receive: receiveSecond, [Symbol.dispose]() {} },
    ]
    const stub = {
      startGatekeeperLogin: async () => ({ url: URL, nonce: NONCE, attempt: attempts.shift() }),
      confirmLogin,
    } as unknown as RpcStub<PublicApi>
    const onSuccess = mount(stub)

    await clickSignIn()
    await settle()
    await returnTicket()
    await tick()
    expect(button().disabled).toBe(false)
    expect(receiveFirst).toHaveBeenCalledOnce()

    await clickSignIn()
    await settle()
    expect(disposeFirst).toHaveBeenCalledOnce()
    expect(authentication.open).toHaveBeenCalledTimes(2)

    receiveFirst.mockResolvedValue(TOKEN)
    await tick()
    await tick()
    expect(receiveFirst).toHaveBeenCalledOnce()
    expect(receiveSecond).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem('authToken')).toBeNull()
    expect(onSuccess).not.toHaveBeenCalled()

    receiveSecond.mockResolvedValue(TOKEN)
    await tick()
    expect(localStorage.getItem('authToken')).toBe(TOKEN)
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(authentication.close).toHaveBeenCalledOnce()
  })

  it('does not re-enter a receive() still in flight', async () => {
    nativeApp()
    const slow = deferred<string | null>()
    receive.mockReturnValue(slow.promise)
    const onSuccess = mount()

    await clickSignIn()
    await settle()
    await tick()
    await tick()
    await tick()
    expect(receive).toHaveBeenCalledOnce()

    slow.resolve(TOKEN)
    await settle()
    expect(localStorage.getItem('authToken')).toBe(TOKEN)
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it('keeps the buttons disabled while a receive() is in flight after the native browser closed', async () => {
    // The server releases the token exactly once. A click that tore down a receive() the server is
    // answering would discard that token, so the buttons come back only between calls.
    const { returnTicket } = nativeApp()
    const slow = deferred<string | null>()
    receive.mockReturnValue(slow.promise)
    mount()

    await clickSignIn()
    await settle()
    await tick()
    expect(receive).toHaveBeenCalledOnce()

    await returnTicket()
    await tick()
    expect(button().disabled).toBe(true)

    slow.resolve(null)
    await settle()
    receive.mockResolvedValue(null)
    await tick()
    expect(button().disabled).toBe(false)
  })

  it('a second click during an in-flight receive() lets it finish first', async () => {
    // The buttons came back between two polls, and the next receive() is in flight when the user
    // clicks again. The new attempt waits for that call; when it releases the token, the first
    // attempt completes the login and no second one is started.
    const { authentication, returnTicket } = nativeApp()
    const slow = deferred<string | null>()
    const dispose = vi.fn<() => void>()
    const startGatekeeperLogin = vi.fn<() => Promise<{ url: string; nonce: string; attempt: RpcStub<LoginAttempt> }>>(
      async () => ({
        url: URL,
        nonce: NONCE,
        attempt: { receive, [Symbol.dispose]: dispose } as unknown as RpcStub<LoginAttempt>,
      }))
    const stub = { startGatekeeperLogin, confirmLogin } as unknown as RpcStub<PublicApi>
    receive.mockResolvedValueOnce(null).mockReturnValue(slow.promise)
    const onSuccess = mount(stub)

    await clickSignIn()
    await settle()
    await returnTicket()
    await tick()
    expect(button().disabled).toBe(false)
    await tick()
    expect(receive).toHaveBeenCalledTimes(2)

    await clickSignIn()
    await settle()
    expect(button().disabled).toBe(true)
    expect(dispose).not.toHaveBeenCalled()
    expect(startGatekeeperLogin).toHaveBeenCalledOnce()

    slow.resolve(TOKEN)
    await settle()
    await settle()

    expect(localStorage.getItem('authToken')).toBe(TOKEN)
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(authentication.open).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
    expect(startGatekeeperLogin).toHaveBeenCalledOnce()
    await tick()
    expect(receive).toHaveBeenCalledTimes(2)
  })
})
