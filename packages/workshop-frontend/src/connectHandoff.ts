// The browser half of the gatekeeper connect handoff (see `GatekeeperVendor.connectAccount` in
// workshop-shared). A connect URL is a bearer capability, so the Workshop opens it as a disowned
// popup carrying the flow's nonce in the popup's own sessionStorage. When the flow finishes, the
// gatekeeper's final page navigates that popup to HANDOFF_PATH on this origin with the single-use
// ticket in the URL fragment, and ConnectHandoffPage redeems ticket and nonce together over the
// popup's own session. Redeeming activates the grant. A sign-in is the same handoff run in the tab
// that started it, with the nonce in that tab's sessionStorage (`startSignInHere`). Native apps
// instead keep the nonce in-app and redeem on their current connection when the system browser
// returns.

import type { AuthenticatedApi, ConnectFlowStart } from '@gadgets/workshop-shared/api'
import { AuthPopupCancelledError, NATIVE_AUTH_KEY, openNativeAuthPopup, type AuthPopup } from './features/native-app/authPopup'
import { nativeConnectCompletion } from './features/native-app/connectSession'

/** Host the backend (and, through the router, every gatekeeper) is served from. */
export function getBackendHost(): string {
  // Only the Vite dev server is hosted separately from the backend. Built assets are served from
  // the same origin in both production and run-local mode.
  if (import.meta.env.DEV) {
    return import.meta.env.VITE_BACKEND_HOST?.trim() || 'localhost:8787'
  }
  return window.location.host
}

/**
 * Path on the Workshop origin a finished connect / sign-in popup lands on, with the ticket in the
 * URL fragment. gatekeeper-kit duplicates the literal, since it must not depend on this package;
 * each package pins it with a test.
 */
export const HANDOFF_PATH = '/connect/handoff'
/** Billing panels refresh after native redemption, not the earlier browser-to-app focus event. */
export const NATIVE_CONNECT_COMPLETE_EVENT = 'cloudflare-os:account-connected'

const HEX_256_PATTERN = /^[0-9a-f]{64}$/

/**
 * The ticket a handoff URL fragment carries (`window.location.hash`, with or without its leading
 * '#', percent-encoded or not), or null unless it decodes to 64 lowercase hex characters.
 */
export function ticketFromHandoffFragment(hash: string): string | null {
  const encoded = hash.startsWith('#') ? hash.slice(1) : hash
  let ticket: string
  try {
    ticket = decodeURIComponent(encoded)
  } catch {
    return null
  }
  return HEX_256_PATTERN.test(ticket) ? ticket : null
}

/** sessionStorage key under which the Workshop writes a flow's `StoredHandoff`. */
export const HANDOFF_KEY = 'gadgets.handoff'

/**
 * The record the Workshop writes into the sessionStorage of the browsing context that runs a flow,
 * for the handoff page to read back there: the flow's nonce, which the page presents with the
 * ticket, and which kind of flow it is. A connect runs in a popup, whose storage the Workshop tab
 * writes before navigating it (`openDisownedPopup`; redeemed with `completeConnectHandoff`). A
 * sign-in runs in the tab that started it (`startSignInHere`; redeemed with `redeemLogin`), so its
 * record also says where that tab goes once it is signed in: a URL on this origin, or a path.
 */
export type StoredHandoff =
  | { kind: 'connect'; nonce: string }
  | { kind: 'login'; nonce: string; returnTo: string }

/**
 * Opens `url` as a popup that holds `handoff` and nothing else of this tab. The popup is opened
 * empty (a same-origin about:blank, so its sessionStorage is ours to write), disowned, given the
 * nonce, and only then navigated, so no page in the flow ever holds `window.opener`: a connect flow
 * can land on pages the deployment does not vouch for (an MCP server the user pasted, say), and an
 * opener handle would let such a page navigate this authenticated tab to a phishing page (reverse
 * tabnabbing). With no opener in play the flow is also indifferent to a provider isolating its
 * pages with COOP.
 *
 * The nonce goes into the popup's storage, not this tab's: it then exists only on the server and
 * in that popup, nothing opened from this tab inherits it, and a handoff link opened any other way
 * (a fresh tab, a pasted URL, a link an attacker sends) holds none and redeems nothing.
 *
 * Disowning is done by hand rather than with the `noopener` feature, which makes `window.open()`
 * return null even on success, indistinguishable from a pop-up block. `name` must be fresh per
 * flow: `window.open('', existingName)` returns an existing window without navigating it, and one
 * parked on a provider page is cross-origin, so the storage write would throw.
 *
 * Throws when the browser blocked the popup, or refused the storage write: without the nonce the
 * flow could never complete, so it is not started, and the popup is closed again.
 * A capable native shell instead uses the system browser and `completeNative`; its nonce stays
 * in the caller's closure, and `completion` settles after the ticket is redeemed back in-app.
 */
export function openDisownedPopup(url: string, name: string, handoff: StoredHandoff,
  completeNative: (ticket: string, signal: AbortSignal) => Promise<void>): AuthPopup {
  const native = openNativeAuthPopup(url, completeNative)
  if (native) return native
  const popup = window.open('', name, 'popup,width=520,height=680')
  if (!popup) throw new Error('Pop-up blocked. Please allow pop-ups and try again.')
  popup.opener = null
  try {
    // about:blank inherits a copy of the opener's storage before we disown it. A stale native
    // relay record must never divert this desktop popup away from its own nonce redemption.
    popup.sessionStorage.removeItem(NATIVE_AUTH_KEY)
    popup.sessionStorage.setItem(HANDOFF_KEY, JSON.stringify(handoff))
  } catch {
    popup.close()
    throw new Error('This browser blocks storage in pop-ups, so the flow cannot complete. Allow site data for this site and try again.')
  }
  popup.location.replace(url)
  return popup
}

/**
 * A window name no popup this origin still has open can share: `<prefix>-<uuid>`. A per-document
 * counter would restart on reload while an earlier disowned popup, still parked on a provider
 * page, keeps its name, and `window.open('', thatName)` would hand that cross-origin window back.
 */
export function uniquePopupName(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`
}

/**
 * Starts a sign-in in this tab: records the flow's nonce and where to come back to, then leaves for
 * `url`. Not a popup: a phone's browser blocks one opened after the round trip that fetches `url`,
 * and a signed-out tab has nothing to keep. The record survives the trip through the gatekeeper and
 * the provider, whose pages on another origin cannot read it (a gatekeeper the router serves on
 * this origin can, as it could a popup's: it is the deployment's own), and is there again when the
 * flow lands this tab on HANDOFF_PATH; a handoff link opened anywhere else finds none. `returnTo`
 * is a URL on this origin, or a path.
 *
 * Throws when the browser refuses the storage write: without the nonce the flow could never
 * complete, so the tab stays where it is.
 */
export function startSignInHere(url: string, nonce: string, returnTo: string): void {
  const handoff: StoredHandoff = { kind: 'login', nonce, returnTo }
  try {
    // As in a popup: a stale native relay record must not divert this tab's own redemption.
    sessionStorage.removeItem(NATIVE_AUTH_KEY)
    sessionStorage.setItem(HANDOFF_KEY, JSON.stringify(handoff))
  } catch {
    throw new Error('This browser blocks site data for this site, so sign-in cannot complete. Allow it and try again.')
  }
  window.location.assign(url)
}

// The connect popup this document opened last, closed before the next one opens: a stale popup
// still parked on a provider page is otherwise left behind the new one.
let lastConnectPopup: AuthPopup | null = null

/**
 * Opens a connect / reconnect / ensure-resources flow as a disowned popup carrying the flow's
 * nonce (see `openDisownedPopup`). The popup redeems the ticket itself on ConnectHandoffPage; the
 * account arrives in this tab through `subscribeConnectedAccounts()`. In native apps the caller
 * awaits ticket redemption on its own API instead; the nonce never enters the system browser.
 * Resolves to `opened` on desktop, or `connected` after native redemption. Rejects when opening,
 * authentication or redemption fails, or the native user cancels. A caller's optional signal
 * closes its pending native popup and cancels redemption/reconnect recovery.
 */
export async function openConnectWindow(flow: ConnectFlowStart,
  api: Pick<AuthenticatedApi, 'completeConnectHandoff'>,
  signal?: AbortSignal): Promise<'opened' | 'connected'> {
  if (signal?.aborted) throw new AuthPopupCancelledError()
  if (lastConnectPopup) {
    try { lastConnectPopup.close() } catch { /* cross-origin or already gone */ }
  }
  const popup = openDisownedPopup(
    flow.url, uniquePopupName('gadgets-connect'), { kind: 'connect', nonce: flow.nonce },
    nativeConnectCompletion(api, flow.nonce))
  lastConnectPopup = popup
  if (!popup.completion) return 'opened'
  const cancel = () => popup.close()
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  try {
    await popup.completion
    window.dispatchEvent(new Event(NATIVE_CONNECT_COMPLETE_EVENT))
    return 'connected'
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

/**
 * The `StoredHandoff` in this document's sessionStorage, removed as it is read (single-use on the
 * client as well as the server), or null when there is none, it is malformed, or storage is
 * unavailable. A sign-in's `returnTo` comes back as an absolute URL, and only if it is on this
 * origin: the validated URL itself, since a path cut from it could name another host (`//host/…`).
 */
export function readStoredHandoff(): StoredHandoff | null {
  let raw: string | null
  try {
    raw = sessionStorage.getItem(HANDOFF_KEY)
    sessionStorage.removeItem(HANDOFF_KEY)
  } catch {
    return null
  }
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { kind, nonce, returnTo } = parsed as { kind?: unknown; nonce?: unknown; returnTo?: unknown }
  if (typeof nonce !== 'string' || !HEX_256_PATTERN.test(nonce)) return null
  if (kind === 'connect') return { kind, nonce }
  if (kind !== 'login' || typeof returnTo !== 'string') return null
  let target: URL
  try {
    target = new URL(returnTo, window.location.origin)
  } catch {
    return null
  }
  // A page of this origin: a blob: URL shares the origin and is not one.
  if (target.origin !== window.location.origin || !/^https?:$/.test(target.protocol)) return null
  return { kind, nonce, returnTo: target.href }
}
