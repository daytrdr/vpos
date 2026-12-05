// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  HANDOFF_KEY, HANDOFF_PATH, openConnectWindow, readStoredHandoff, startSignInHere,
  ticketFromHandoffFragment, uniquePopupName,
} from './connectHandoff'
import { createRouter } from './router'
import { NATIVE_AUTH_KEY } from './features/native-app/authPopup'

const TICKET = 'a'.repeat(64)
const NONCE = 'b'.repeat(64)
const FEATURES = 'popup,width=520,height=680'

// A popup as window.open returns it: an opener pointing back at us, its own storage, and a location
// to navigate. `openerAtReplace` records what the opener was when the navigation happened.
function fakePopup() {
  const store = new Map<string, string>()
  const popup = {
    opener: window as Window | null,
    openerAtReplace: undefined as Window | null | undefined,
    close: vi.fn<() => void>(),
    sessionStorage: {
      store,
      removeItem: (key: string) => { store.delete(key) },
      setItem: vi.fn<(key: string, value: string) => void>((key, value) => { store.set(key, value) }),
    },
    location: {
      replace: vi.fn<(url: string) => void>(() => { popup.openerAtReplace = popup.opener }),
    },
  }
  return popup
}

describe('openConnectWindow', () => {
  const api = { completeConnectHandoff: vi.fn<(ticket: string, nonce: string) => Promise<void>>().mockResolvedValue(undefined) }
  afterEach(() => {
    vi.restoreAllMocks()
    sessionStorage.clear()
  })

  it('opens an empty popup under a fresh name, disowns it, gives it the nonce, then navigates it', async () => {
    const popup = fakePopup()
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)

    await expect(openConnectWindow({ url: 'https://gk.example/connect', nonce: NONCE }, api)).resolves.toBe('opened')
    expect(open).toHaveBeenCalledExactlyOnceWith('', expect.stringMatching(/^gadgets-connect-/), FEATURES)
    expect(open.mock.calls[0][1]).not.toContain('noopener')
    expect(open.mock.calls[0][2]).not.toContain('noopener')
    // Disowned before it is navigated, so no page in the flow ever sees window.opener.
    expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith('https://gk.example/connect')
    expect(popup.openerAtReplace).toBeNull()
    expect(popup.opener).toBeNull()
    // The nonce is written while the popup is still our about:blank, before the navigation.
    expect(popup.sessionStorage.setItem.mock.invocationCallOrder[0])
      .toBeLessThan(popup.location.replace.mock.invocationCallOrder[0])
  })

  it('writes the handoff record into the popup, and nothing into this tab', () => {
    const popup = fakePopup()
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)

    openConnectWindow({ url: 'https://gk.example/connect', nonce: NONCE }, api)

    expect(popup.sessionStorage.setItem).toHaveBeenCalledExactlyOnceWith(
      HANDOFF_KEY, JSON.stringify({ kind: 'connect', nonce: NONCE }))
    expect(JSON.parse(popup.sessionStorage.store.get(HANDOFF_KEY)!)).toEqual({ kind: 'connect', nonce: NONCE })
    expect(sessionStorage.length).toBe(0)
  })

  it('clears an inherited native relay record before navigating a desktop popup', async () => {
    const popup = fakePopup()
    popup.sessionStorage.store.set(NATIVE_AUTH_KEY, JSON.stringify({ id: 'c'.repeat(64), expiresAt: Date.now() + 60000 }))
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    await openConnectWindow({ url: 'https://gk.example/connect', nonce: NONCE }, api)
    expect(popup.sessionStorage.store.has(NATIVE_AUTH_KEY)).toBe(false)
    expect(popup.sessionStorage.store.has(HANDOFF_KEY)).toBe(true)
  })

  it('closes the previous connect popup and names the next one differently', () => {
    const first = fakePopup()
    const second = fakePopup()
    const open = vi.spyOn(window, 'open')
      .mockReturnValueOnce(first as unknown as Window)
      .mockReturnValueOnce(second as unknown as Window)

    openConnectWindow({ url: 'https://gk.example/one', nonce: NONCE }, api)
    expect(first.close).not.toHaveBeenCalled()
    openConnectWindow({ url: 'https://gk.example/two', nonce: 'c'.repeat(64) }, api)

    expect(first.close).toHaveBeenCalledOnce()
    expect(second.close).not.toHaveBeenCalled()
    expect(open.mock.calls[0][1]).not.toBe(open.mock.calls[1][1])
    expect(second.location.replace).toHaveBeenCalledExactlyOnceWith('https://gk.example/two')
  })

  it('tells the user when the browser blocked the popup', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)

    await expect(openConnectWindow({ url: 'https://gk.example/connect', nonce: NONCE }, api))
      .rejects.toThrow('Pop-up blocked. Please allow pop-ups and try again.')
  })

  it('closes the popup and throws when it refuses the storage write, starting nothing', async () => {
    // Without the nonce the flow could never complete, so the user hears it now, not after the
    // provider's consent screen.
    const popup = fakePopup()
    popup.sessionStorage.setItem.mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)

    await expect(openConnectWindow({ url: 'https://gk.example/connect', nonce: NONCE }, api))
      .rejects.toThrow(/blocks storage in pop-ups/)
    expect(popup.close).toHaveBeenCalledOnce()
    expect(popup.location.replace).not.toHaveBeenCalled()
  })
})

describe('uniquePopupName', () => {
  it('names each popup with a random suffix, not a counter', () => {
    const first = uniquePopupName('gadgets-connect')
    const second = uniquePopupName('gadgets-connect')
    expect(first).toMatch(/^gadgets-connect-[0-9a-f-]{36}$/)
    expect(second).toMatch(/^gadgets-connect-[0-9a-f-]{36}$/)
    expect(second).not.toBe(first)
  })
})

describe('startSignInHere', () => {
  const URL = 'https://workshop.example/gatekeeper/example/login'

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    sessionStorage.clear()
  })

  it('records the nonce and the way back in this tab, then leaves for the flow', () => {
    const assign = vi.fn<(url: string) => void>()
    vi.stubGlobal('location', { origin: 'https://workshop.example', assign })
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    sessionStorage.setItem(NATIVE_AUTH_KEY, 'stale')
    setItem.mockClear()

    startSignInHere(URL, NONCE, '/workspace/7?tab=files')

    expect(assign).toHaveBeenCalledExactlyOnceWith(URL)
    expect(setItem.mock.invocationCallOrder[0]).toBeLessThan(assign.mock.invocationCallOrder[0])
    // A relay record left from a native flow would send the handoff page elsewhere.
    expect(sessionStorage.getItem(NATIVE_AUTH_KEY)).toBeNull()
    // What the handoff page reads back when the flow returns to this tab.
    expect(readStoredHandoff())
      .toEqual({ kind: 'login', nonce: NONCE, returnTo: 'https://workshop.example/workspace/7?tab=files' })
  })

  it('stays put when the browser refuses the storage write', () => {
    const assign = vi.fn<(url: string) => void>()
    vi.stubGlobal('location', { origin: 'https://workshop.example', assign })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })

    expect(() => startSignInHere(URL, NONCE, '/')).toThrow(/blocks site data/)
    expect(assign).not.toHaveBeenCalled()
  })
})

describe('readStoredHandoff', () => {
  afterEach(() => { sessionStorage.clear() })

  it('returns the record and removes it', () => {
    sessionStorage.setItem(HANDOFF_KEY, JSON.stringify({ kind: 'connect', nonce: NONCE }))

    expect(readStoredHandoff()).toEqual({ kind: 'connect', nonce: NONCE })
    expect(sessionStorage.getItem(HANDOFF_KEY)).toBeNull()
    expect(readStoredHandoff()).toBeNull()
  })

  it("gives a sign-in's way back as a URL on this origin", () => {
    const origin = window.location.origin
    const wayBack = (returnTo: string) => {
      sessionStorage.setItem(HANDOFF_KEY, JSON.stringify({ kind: 'login', nonce: NONCE, returnTo }))
      const handoff = readStoredHandoff()
      return handoff?.kind === 'login' ? handoff.returnTo : handoff
    }

    expect(wayBack('/workspace/7?tab=files#notes')).toBe(`${origin}/workspace/7?tab=files#notes`)
    expect(wayBack(`${origin}/blueprint/x`)).toBe(`${origin}/blueprint/x`)
    // A page on this origin whose path begins with two slashes: cut down to that path, it would
    // name another host. Whole, it still leads here.
    const doubled = wayBack(`${origin}//evil.example/x`)
    expect(doubled).toBe(`${origin}//evil.example/x`)
    expect(new URL(doubled as string, origin).origin).toBe(origin)
  })

  it.each([
    ['malformed JSON', '{kind:'],
    ['an unknown kind', JSON.stringify({ kind: 'reconnect', nonce: NONCE })],
    ['a non-hex nonce', JSON.stringify({ kind: 'connect', nonce: 'g'.repeat(64) })],
    ['an uppercase nonce', JSON.stringify({ kind: 'connect', nonce: 'B'.repeat(64) })],
    ['a short nonce', JSON.stringify({ kind: 'connect', nonce: 'b'.repeat(63) })],
    ['a missing nonce', JSON.stringify({ kind: 'connect' })],
    ['a non-object', JSON.stringify('connect')],
    ['a sign-in with nowhere to go back to', JSON.stringify({ kind: 'login', nonce: NONCE })],
    ['a sign-in going back to another site', JSON.stringify({ kind: 'login', nonce: NONCE, returnTo: 'https://evil.example/' })],
    ['a sign-in going back to another host by a scheme-less URL', JSON.stringify({ kind: 'login', nonce: NONCE, returnTo: '//evil.example/' })],
    ['a sign-in going back to another host by backslashes', JSON.stringify({ kind: 'login', nonce: NONCE, returnTo: '/\\evil.example/' })],
    ['a sign-in going back to a script', JSON.stringify({ kind: 'login', nonce: NONCE, returnTo: 'javascript:alert(1)' })],
    ['a sign-in going back to a blob of this origin', JSON.stringify({ kind: 'login', nonce: NONCE, returnTo: `blob:${window.location.origin}/0b9c7a52-6a3e-4a4b-9d0e-2f3c1a5b7d90` })],
  ])('returns null and removes the key for %s', (_label, stored) => {
    sessionStorage.setItem(HANDOFF_KEY, stored)

    expect(readStoredHandoff()).toBeNull()
    expect(sessionStorage.getItem(HANDOFF_KEY)).toBeNull()
  })

  it('returns null when nothing is stored', () => {
    expect(readStoredHandoff()).toBeNull()
  })
})

describe('ticketFromHandoffFragment', () => {
  it('accepts a 64-hex ticket with or without the leading #', () => {
    expect(ticketFromHandoffFragment(`#${TICKET}`)).toBe(TICKET)
    expect(ticketFromHandoffFragment(TICKET)).toBe(TICKET)
  })

  it('decodes a percent-encoded ticket', () => {
    expect(ticketFromHandoffFragment(`#${encodeURIComponent(TICKET)}`)).toBe(TICKET)
    expect(ticketFromHandoffFragment(`#%61${'a'.repeat(63)}`)).toBe(TICKET)
  })

  it.each([
    ['uppercase hex', `#${TICKET.toUpperCase()}`],
    ['63 characters', `#${'a'.repeat(63)}`],
    ['65 characters', `#${'a'.repeat(65)}`],
    ['a malformed escape', '#%zz'],
    ['an empty string', ''],
    ['a bare #', '#'],
  ])('rejects %s', (_label, hash) => {
    expect(ticketFromHandoffFragment(hash)).toBeNull()
  })
})

describe('HANDOFF_PATH', () => {
  it('is the path the kit navigates a finished popup to, and one the SPA routes', () => {
    expect(HANDOFF_PATH).toBe('/connect/handoff')
    // The real route tree, so a renamed or missing routes/connect.handoff.tsx fails here.
    expect(createRouter().routesByPath[HANDOFF_PATH]).toBeDefined()
  })
})
