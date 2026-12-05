// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import {
  AUTH_ERROR_CODES, createAuthError,
  type PublicApi, type AuthenticatedApi, type AiChatAuthorInfo,
} from '@gadgets/workshop-shared/api'
import { setReportedUserId } from './errorReporting'
import { useAuth } from './useAuth'
import { nativeConnectCompletion } from './features/native-app/connectSession'
import { disconnectNativeNotificationEnrollment } from './features/notifications/nativeNotificationEnrollment'

vi.mock('./errorReporting', () => ({
  setReportedUserId: vi.fn<(reportedUserId: string | undefined) => void>(),
}))
vi.mock('./features/notifications/nativeNotificationEnrollment', () => ({
  disconnectNativeNotificationEnrollment: vi.fn<() => void>(),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const person: AiChatAuthorInfo = { type: 'user', id: 'person@example.com', name: 'Person' }

/**
 * A public API whose authenticated stub resolves `whoami` to `author`, or rejects without one.
 * `logout` stands in for the server ending the session.
 */
function stubPublicApi(
  author?: AiChatAuthorInfo,
  logout: (token: string) => Promise<void> = async () => {},
): RpcStub<PublicApi> {
  const authenticated = {
    onRpcBroken: () => {},
    whoami: async () => {
      if (!author) throw new Error('session gone')
      return author
    },
    amIAdmin: async () => false,
    [Symbol.dispose]: () => {},
  }
  return {
    authenticate: () => authenticated,
    authenticateFromCfAccess: () => authenticated,
    logout,
  } as unknown as RpcStub<PublicApi>
}

/**
 * A public API whose `whoami` stays pending until released, for the window in which an answer can
 * arrive after a logout or a newer authentication has superseded it.
 *
 * Each authentication gets its own deferred, so `release(nth, ...)` can answer an earlier lookup
 * after a later one — the ordering a shared promise could not express.
 */
function deferredPublicApi(logout: (token: string) => Promise<void> = async () => {}): {
  api: RpcStub<PublicApi>
  release: (nth: number, author: AiChatAuthorInfo) => void
  refuse: (nth: number, error: Error) => void
} {
  const lookups: PromiseWithResolvers<AiChatAuthorInfo>[] = []
  const authenticate = () => {
    const lookup = Promise.withResolvers<AiChatAuthorInfo>()
    lookups.push(lookup)
    return { whoami: () => lookup.promise, onRpcBroken: () => {}, [Symbol.dispose]: () => {} }
  }
  return {
    api: {
      authenticate, authenticateFromCfAccess: authenticate, logout,
    } as unknown as RpcStub<PublicApi>,
    release: (nth, author) => lookups[nth].resolve(author),
    refuse: (nth, error) => lookups[nth].reject(error),
  }
}

/** What the server answers for a session it no longer accepts. */
const sessionRefused = () => createAuthError(AUTH_ERROR_CODES.invalidSessionToken)

type Controls = { login: (token: string) => void; logout: () => void }

describe('useAuth error reporting identity', () => {
  const roots: Root[] = []
  const containers: HTMLDivElement[] = []

  afterEach(() => {
    act(() => roots.forEach(root => root.unmount()))
    roots.length = 0
    containers.forEach(container => container.remove())
    containers.length = 0
    localStorage.clear()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  /**
   * Mounts an independent `useAuth` instance, returning its login/logout handles and a reader for
   * what it last rendered.
   */
  async function mount(
    publicApi: RpcStub<PublicApi>,
    hook: typeof useAuth = useAuth,
  ): Promise<{ controls: Controls; root: Root; state: () => ReturnType<typeof useAuth> }> {
    const captured: { controls?: Controls; state?: ReturnType<typeof useAuth> } = {}
    function Consumer() {
      const state = hook(publicApi)
      captured.controls = { login: state.login, logout: state.logout }
      captured.state = state
      return null
    }

    const container = document.createElement('div')
    document.body.append(container)
    containers.push(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => root.render(<Consumer />))
    return { controls: captured.controls!, root, state: () => captured.state! }
  }

  it('names the user when a stored token authenticates on mount', async () => {
    localStorage.setItem('authToken', 'stored-token')
    await mount(stubPublicApi(person))

    expect(setReportedUserId).toHaveBeenCalledExactlyOnceWith('person@example.com')
  })

  it('names the user after an inline login with no provider mounted', async () => {
    // The public blueprint page renders outside AuthProvider and logs in through its own useAuth
    // instance. Attaching identity in the provider left that whole session reporting anonymously.
    const { controls } = await mount(stubPublicApi(person))
    expect(setReportedUserId).not.toHaveBeenCalled()

    await act(async () => controls.login('fresh-token'))

    expect(setReportedUserId).toHaveBeenCalledExactlyOnceWith('person@example.com')
  })

  it('names the user when CF Access authenticates without a token', async () => {
    vi.stubEnv('VITE_CF_ACCESS_MODE', 'true')
    vi.resetModules()
    // Both imports must come from the reset registry, or the assertion would watch a mock instance
    // that the freshly imported hook never calls.
    const { setReportedUserId: setId } = await import('./errorReporting')
    const { useAuth: cfAccessUseAuth } = await import('./useAuth')

    await mount(stubPublicApi(person), cfAccessUseAuth)

    expect(setId).toHaveBeenCalledExactlyOnceWith('person@example.com')
  })

  it('keeps the identity when one instance unmounts while another stays mounted', async () => {
    localStorage.setItem('authToken', 'stored-token')
    const api = stubPublicApi(person)
    await mount(api)
    const { root: inner } = await mount(api)

    // The blueprint page nests its own instance inside the root's. Clearing on unmount would let
    // navigating away from that page blank an identity the root still holds.
    act(() => inner.unmount())
    roots.splice(roots.indexOf(inner), 1)

    expect(setReportedUserId).not.toHaveBeenCalledWith(undefined)
  })

  it('clears the identity on logout', async () => {
    localStorage.setItem('authToken', 'stored-token')
    const { controls } = await mount(stubPublicApi(person))

    act(() => controls.logout())

    expect(setReportedUserId).toHaveBeenLastCalledWith(undefined)
  })

  it('ends the session on the server on logout, and forgets the token even if that fails', async () => {
    using _ = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logout = vi.fn<(token: string) => Promise<void>>().mockRejectedValue(new Error('offline'))
    localStorage.setItem('authToken', 'stored-token')
    const { controls } = await mount(stubPublicApi(person, logout))

    await act(async () => controls.logout())

    expect(logout).toHaveBeenCalledExactlyOnceWith('stored-token')
    expect(localStorage.getItem('authToken')).toBeNull()
  })

  it('asks the server to end nothing when no token was signed in', async () => {
    const logout = vi.fn<(token: string) => Promise<void>>().mockResolvedValue(undefined)
    const { controls } = await mount(stubPublicApi(person, logout))

    act(() => controls.logout())

    expect(logout).not.toHaveBeenCalled()
  })

  it('signs out when the server no longer accepts the stored session', async () => {
    // An expired session otherwise leaves the signed-in shell up, with every call failing.
    localStorage.setItem('authToken', 'stored-token')
    const logout = vi.fn<(token: string) => Promise<void>>().mockResolvedValue(undefined)
    const { api, refuse } = deferredPublicApi(logout)
    const { state } = await mount(api)
    expect(state().isAuthenticated).toBe(true)

    await act(async () => refuse(0, sessionRefused()))

    expect(state().isAuthenticated).toBe(false)
    expect(localStorage.getItem('authToken')).toBeNull()
    expect(logout).toHaveBeenCalledExactlyOnceWith('stored-token')
  })

  it('stays signed in when the identity lookup fails for another reason', async () => {
    localStorage.setItem('authToken', 'stored-token')
    const { api, refuse } = deferredPublicApi()
    const { state } = await mount(api)

    await act(async () => refuse(0, new Error('Peer closed WebSocket')))

    expect(state().isAuthenticated).toBe(true)
    expect(localStorage.getItem('authToken')).toBe('stored-token')
  })

  it('keeps a newer sign-in when the session it replaced is refused late', async () => {
    localStorage.setItem('authToken', 'stored-token')
    const logout = vi.fn<(token: string) => Promise<void>>().mockResolvedValue(undefined)
    const { api, refuse } = deferredPublicApi(logout)
    const { controls, state } = await mount(api)
    await act(async () => controls.login('fresh-token'))
    localStorage.setItem('authToken', 'fresh-token')

    await act(async () => refuse(0, sessionRefused()))

    expect(state().isAuthenticated).toBe(true)
    expect(localStorage.getItem('authToken')).toBe('fresh-token')
    expect(logout).not.toHaveBeenCalled()
  })

  it('takes up a newer sign-in another tab stored, rather than signing it out', async () => {
    localStorage.setItem('authToken', 'stored-token')
    const logout = vi.fn<(token: string) => Promise<void>>().mockResolvedValue(undefined)
    const { api, refuse, release } = deferredPublicApi(logout)
    const { state } = await mount(api)
    // Another tab signs in again while this one's lookup is still out.
    localStorage.setItem('authToken', 'other-tab-token')

    await act(async () => refuse(0, sessionRefused()))

    expect(localStorage.getItem('authToken')).toBe('other-tab-token')
    expect(logout).not.toHaveBeenCalled()
    expect(state().token).toBe('other-tab-token')
    await act(async () => release(1, person))
    expect(setReportedUserId).toHaveBeenCalledExactlyOnceWith('person@example.com')

    // Were that one refused too, there is nothing newer to take up, and it signs out.
    await act(async () => state().login('other-tab-token'))
    await act(async () => refuse(2, sessionRefused()))
    expect(state().isAuthenticated).toBe(false)
    expect(localStorage.getItem('authToken')).toBeNull()
  })

  it('shows the sign-in page after a reconnect when another tab has signed out', async () => {
    localStorage.setItem('authToken', 'stored-token')
    let state: ReturnType<typeof useAuth> | undefined
    const Consumer = ({ api }: { api: RpcStub<PublicApi> }) => {
      state = useAuth(api)
      return null
    }
    const container = document.createElement('div')
    document.body.append(container)
    containers.push(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => root.render(<Consumer api={stubPublicApi(person)} />))
    expect(state!.isAuthenticated).toBe(true)

    // The other tab's sign-out forgot the token every tab shares; then this one's connection drops.
    localStorage.removeItem('authToken')
    await act(async () => root.render(<Consumer api={stubPublicApi(person)} />))

    expect(state!.isAuthenticated).toBe(false)
    expect(state!.token).toBeNull()
    // Error reports stop naming the user who is no longer signed in here.
    expect(setReportedUserId).toHaveBeenLastCalledWith(undefined)
  })

  it('keeps the identity another instance holds when one mounts signed out', async () => {
    localStorage.setItem('authToken', 'stored-token')
    await mount(stubPublicApi(person))
    localStorage.removeItem('authToken')

    await mount(stubPublicApi(person))

    expect(setReportedUserId).toHaveBeenCalledExactlyOnceWith('person@example.com')
  })

  it('leaves an Access session alone when the server refuses it', async () => {
    vi.stubEnv('VITE_CF_ACCESS_MODE', 'true')
    vi.resetModules()
    const { useAuth: cfAccessUseAuth } = await import('./useAuth')
    const { api, refuse } = deferredPublicApi()
    const { state } = await mount(api, cfAccessUseAuth)

    await act(async () => refuse(0, sessionRefused()))

    expect(state().isAuthenticated).toBe(true)
  })

  it('says an Access account is blocked rather than showing the signed-in shell', async () => {
    vi.stubEnv('VITE_CF_ACCESS_MODE', 'true')
    vi.resetModules()
    const { useAuth: cfAccessUseAuth } = await import('./useAuth')
    const { api, refuse } = deferredPublicApi()
    const { state } = await mount(api, cfAccessUseAuth)
    expect(state().isAuthenticated).toBe(true)

    await act(async () => refuse(0, createAuthError(AUTH_ERROR_CODES.accountBlocked)))

    expect(state().isAuthenticated).toBe(false)
    expect(state().error).toBe('This account has been blocked by an administrator.')
    expect(setReportedUserId).not.toHaveBeenCalled()
  })

  it('disconnects native push enrollment and ends the native session on CFOS logout', async () => {
    const sessionEnded = vi.fn<() => void>()
    vi.stubGlobal('cloudflareOSNative', {
      version: 1, isAvailable: () => true, loginReady: () => {}, returnToInstalls: () => {}, sessionEnded,
    })
    localStorage.setItem('authToken', 'stored-token')
    const { controls } = await mount(stubPublicApi(person))
    act(() => controls.logout())
    expect(disconnectNativeNotificationEnrollment).toHaveBeenCalledOnce()
    expect(sessionEnded).toHaveBeenCalledOnce()
  })

  it.each(['disconnect', 'session-ended'] as const)('finishes local logout when the native %s callback throws', async callback => {
    using _ = vi.spyOn(console, 'error').mockImplementation(() => {})
    localStorage.setItem('authToken', 'stored-token')
    vi.stubGlobal('cloudflareOSNative', {
      version: 1, isAvailable: () => true, loginReady: () => {}, returnToInstalls: () => {},
      sessionEnded: () => { if (callback === 'session-ended') throw new Error('native bridge unavailable') },
    })
    if (callback === 'disconnect') vi.mocked(disconnectNativeNotificationEnrollment)
      .mockImplementationOnce(() => { throw new Error('native bridge unavailable') })
    const { controls } = await mount(stubPublicApi(person))
    act(() => controls.logout())
    expect(disconnectNativeNotificationEnrollment).toHaveBeenCalledOnce()
    expect(localStorage.getItem('authToken')).toBeNull()
    expect(setReportedUserId).toHaveBeenLastCalledWith(undefined)
  })

  it('ignores a lookup that resolves after logout', async () => {
    localStorage.setItem('authToken', 'stored-token')
    const { api, release } = deferredPublicApi()
    const { controls } = await mount(api)

    act(() => controls.logout())
    expect(setReportedUserId).toHaveBeenLastCalledWith(undefined)

    // Disposing the stub is not a defence: capnweb does not guarantee that disposal rejects a call
    // already in flight, so a slow lookup could otherwise name a user who has just signed out.
    await act(async () => release(0, person))

    expect(setReportedUserId).not.toHaveBeenCalledWith('person@example.com')
    expect(setReportedUserId).toHaveBeenLastCalledWith(undefined)
  })

  it('ignores a lookup superseded by a newer authentication', async () => {
    localStorage.setItem('authToken', 'stored-token')
    const { api, release } = deferredPublicApi()
    const { controls } = await mount(api)
    await act(async () => controls.login('fresh-token'))

    // The newer authentication supersedes the first lookup, so answering that one last must not let
    // it win. Only the generation distinguishes them; arrival order alone would pick the stale id.
    await act(async () => release(0, { ...person, id: 'stale@example.com' }))
    expect(setReportedUserId).not.toHaveBeenCalledWith('stale@example.com')

    await act(async () => release(1, person))
    expect(setReportedUserId).toHaveBeenLastCalledWith('person@example.com')
  })

  it('does not name a person for an author that is not a user account', async () => {
    localStorage.setItem('authToken', 'stored-token')
    await mount(stubPublicApi({ type: 'agent', id: 'gpt-5.1-pro', name: 'GPT' }))

    expect(setReportedUserId).not.toHaveBeenCalled()
  })

  it('names nobody when the identity lookup fails', async () => {
    localStorage.setItem('authToken', 'stored-token')
    await mount(stubPublicApi())

    expect(setReportedUserId).not.toHaveBeenCalled()
  })

  it('keeps a native connect attached to this hook when its public RPC is replaced', async () => {
    const connection = () => {
      const completeConnectHandoff = vi.fn<(ticket: string, nonce: string) => Promise<void>>().mockResolvedValue(undefined)
      const authenticated = { whoami: async () => person, completeConnectHandoff,
        onRpcBroken: () => {}, [Symbol.dispose]: () => {} }
      const api = { authenticate: () => authenticated } as unknown as RpcStub<PublicApi>
      return { api, completeConnectHandoff }
    }
    const first = connection(), next = connection()
    localStorage.setItem('authToken', 'stored-token')
    let current: RpcStub<AuthenticatedApi> | null = null
    const Consumer = ({ api }: { api: RpcStub<PublicApi> }) => {
      current = useAuth(api).authenticatedApi
      return null
    }
    const container = document.createElement('div')
    document.body.append(container)
    containers.push(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => root.render(<Consumer api={first.api} />))
    const complete = nativeConnectCompletion(current!, 'b'.repeat(64))
    await act(async () => root.render(<Consumer api={next.api} />))
    await complete('a'.repeat(64), new AbortController().signal)
    expect(first.completeConnectHandoff).not.toHaveBeenCalled()
    expect(next.completeConnectHandoff).toHaveBeenCalledExactlyOnceWith('a'.repeat(64), 'b'.repeat(64))
  })
})
