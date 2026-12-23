# Sign-in via authentication gatekeepers

Sign-in is provided by **authentication gatekeepers** — gatekeepers that advertise `providesAuth`
and can return a provider-verified email. Each such gatekeeper uses a single OAuth app for both
sign-in and (when the user later connects it) its capabilities, so there's only one OAuth app per
provider — no separate "login" vs. "gatekeeper" apps.

It's an optional, **additive** feature: for each allowlisted, auth-capable gatekeeper a "Continue
with …" button appears **alongside** the normal username/password form. Off by default — with an
empty allowlist the Workshop behaves as before (username/password, or Cloudflare Access).

The deployment opts gatekeepers into sign-in via the `AUTH_GATEKEEPERS` allowlist (comma-separated
vendor ids). Set `DISABLE_PASSWORD_AUTH=true` to hide username/password and offer gatekeeper sign-in
only (ignored unless the allowlist is non-empty, to avoid locking everyone out).

## Identity: keyed by verified email

The primary account key is always the user's **verified email**. Signing in with any allowlisted
gatekeeper that yields the same verified email resolves to the same account — its `UserDurableObject`
is addressed by `idFromName(email)` (the same scheme as Cloudflare Access). Each gatekeeper must only
return an email the provider has verified (Google `email_verified`, a GitHub primary+verified email,
the Cloudflare account email, Clerk `email_verified`); otherwise it returns null and can't be used
to sign in.

## Incremental scopes

Sign-in requests only the **minimal scopes** needed to verify the user's email (e.g. GitHub
`read:user user:email`, Google `openid email profile`, Cloudflare `offline_access user-details.read`,
Clerk `openid email`),
and the gatekeeper grant created for login is **transient** — it self-destructs shortly after the
email is read, so signing in never leaves a broad authorization lying around. The fuller capability
scopes (repos, Gmail/Docs, AI Gateway billing) are requested only later, when the user explicitly
**connects the gatekeeper** (`connectAccount(vendorId)` with the default `scopes: "full"`), which is
what persists a usable connected account. `GatekeeperVendor.connectAccount` takes
`{ scopes: "auth" | "full" }` to choose between the two.

## Sign-in flow

1. The client calls `PublicApi.startGatekeeperLogin(vendorId)`. The backend mints a per-flow
   nonce, creates a short-lived `PendingLogin` DO named by the nonce's hash, hands the gatekeeper a
   `LoginConnectCallbackImpl`, and returns the gatekeeper's OAuth `url`, the `nonce`, and an
   `attempt` stub (a capability wrapping the `PendingLogin` DO — no login id is exposed to the
   client). The handoff that follows is the same one every connect flow uses; see
   [connect-handoff.md](connect-handoff.md).
2. The client records the nonce in its tab's own sessionStorage and navigates the tab to `url`
   (`startSignInHere` in `connectHandoff.ts`). There is no pop-up: a phone's browser blocks one
   opened after the round trip that fetches `url`, and a signed-out tab has nothing to keep.
3. When the gatekeeper finishes, it calls `complete(user)`. The callback reads
   `user.getAuthenticatedEmail()`, resolves/creates the email-keyed `UserDurableObject`, mints a
   session, and parks the `"<email>:<secret>"` token in the `PendingLogin` DO under the hash of a
   fresh handoff ticket. `complete()` returns that ticket, and the gatekeeper's final page
   (`connectHandoffPageHtml` in gatekeeper-kit) navigates the tab to the Workshop's
   `/connect/handoff` page with the ticket in the URL fragment.
4. That page calls `PublicApi.redeemLogin(ticket, nonce)`, which finds the `PendingLogin` DO by the
   nonce's hash and releases the token if the ticket matches, once. This is what binds the session
   to the browser that started the attempt: the sign-in URL is a bearer capability, so an attacker
   who phished a victim into finishing the flow holds the nonce but never the ticket, which went to
   the victim's browser, where there is no nonce to present it with; the unreceived token is wiped
   after two minutes. `attempt` is not used: it did not survive the tab's navigation.
5. The page stores the token and sends the tab back to where the sign-in started, which
   authenticates as usual.

A native app's flow runs in the system browser instead, while its page stays put: it keeps the
nonce in-app, calls `confirmLogin(ticket, nonce)` with the ticket the browser returns, and polls
`attempt.receive()`, which releases the token only once it is confirmed (see below).

Sign-in does **not** persist a connected account: the minimal-scope grant is only used to read the
email and is then discarded by the gatekeeper. To use a gatekeeper's capabilities (repos, Gmail/Docs)
or Cloudflare AI Gateway billing, the user explicitly **connects** it afterward (which requests the
full scopes and persists the connection).

## Native app return after installation sign-in

The native Cloudflare OS shell uses a system authentication session, rather than an embedded web
view, to sign in to an installation. This is required for identity-provider and security-key flows
that reject or cannot complete in embedded browsers. The app opens the installation with a fresh
opaque `cfos_native_state` value and a fresh, non-extractable P-256 key pair, passing only the
public key as `cfos_native_key`. That uncompressed 65-byte public key is encoded as 87 characters
of unpadded base64url.

Once the browser is authenticated, the Workshop presents an explicit **Continue in Cloudflare
OS** confirmation. It does not mint a transfer merely because a specially formed URL was loaded.
After confirmation:

1. `AuthenticatedApi.beginDeviceSessionHandoff()` stages an encrypted transfer in the authenticated
   user's Durable Object. Page JavaScript receives its routing `userDoId` and a single-use, 256-bit
   hex `ticket`; only the ticket's SHA-256 hash is stored with the transfer. It never receives the
   encrypted envelope or its credential. Retrying a staged state reissues the ticket without
   minting another credential, invalidating the earlier ticket.
2. The page performs a same-origin, top-level form POST containing `userDoId`, `state`, and `ticket`
   to `/api/device-session/callback`. The ticket is required to redeem the transfer, while the
   navigation headers are CSRF checks, not authentication. In Access mode the route also verifies
   the Access JWT and requires its user to own the `userDoId`, including when the backend Worker
   is reached directly. The endpoint rejects fetches, frames, cross-origin requests, duplicate
   fields, malformed values, and wrong owners before it consumes anything.
3. The endpoint atomically consumes the staged record and returns a `303` to the fixed claimed HTTPS
   app link `https://os.cloudflare.app/oauthredirect?cfos_callback=install-connected&…` for mobile
   (see below for desktop callback delivery). The native
   app verifies the state, decrypts the envelope with its per-attempt private key, and validates the
   credential before storing it in platform secure storage. A web page cannot claim this callback;
   the app-domain association controls which installed native app receives it.

The transfer is server-enforced as single-use and expires after two minutes, independently of the
credential encrypted inside it. A password or gatekeeper-authenticated installation gets a new
Workshop device session which remains unusable until the callback consumes the transfer and which
the server expires after 30 days. A Cloudflare Access installation transfers its current Access
JWT; that credential retains the Access policy and JWT `exp` chosen by the installation's Access
configuration. The native app cannot refresh or extend it, and the user must complete Access again
after it expires. The app also needs to preserve any Access binding cookie required by that
installation's policy.

The encrypted wire payload is a `DeviceSessionTransfer`: a discriminated credential plus the
two-minute transfer deadline. Its `workshop` token is `<user-id>:<standard-base64-secret>` (the
32-byte session secret is padded standard base64); its `cloudflare-access` token is the Access
application JWT. The envelope's P-256 public key, salt, IV, and ciphertext are all unpadded
base64url. Encryption uses ephemeral P-256 ECDH, HKDF-SHA-256, and AES-GCM with the opaque state as
additional authenticated data. There is no central native-login relay, poller, or cross-install
session store; each installation owns and consumes its transfers.

Inside an installation's embedded web view, the native shell exposes the versioned
`window.cloudflareOSNative` capability. The Workshop calls `loginReady()` only after its normal
`whoami()` call confirms authentication. It may call `loginReady()` again after a reconnect, so the
app treats that notification as idempotent. The Workshop offers **Back to installs** through
`returnToInstalls()`.
Notification enrollment is an optional capability on the same object. The legacy notification
globals remain temporarily as a fallback for the currently distributed TestFlight build; new
navigation and login behavior uses only the versioned object. These native hooks are available in
every installation and are not conditioned on Cloudflare Access mode.

### Desktop callback delivery

Desktop clients use the same encrypted device-session protocol and explicit browser confirmation.
They bind a fresh IPv4 loopback listener before opening the system browser and use state of the
form `desktop-v1.<port>.<43-character-base64url-nonce>`. The callback route recognizes only this
reserved form, a port in 1024–65535, and the fixed destination
`http://127.0.0.1:<port>/oauthredirect`; malformed desktop state fails before ticket consumption.
All other state retains the claimed HTTPS mobile callback. No arbitrary redirect URL, host,
scheme, or path is accepted. Only ciphertext crosses loopback, authenticated against the complete
state and decryptable by that attempt's private key. Desktop listeners validate their exact Host,
state, envelope and deadline, consume one response, and close on completion/cancellation/timeout.
Like mobile shells, desktop clients commit the credential only after their origin-bound main-frame
native bridge reports authenticated `loginReady`. App sign-in is separate from any local Computer
Operator registration or permission grant. Access policies requiring an additional binding cookie
still need that cookie; encrypted JWT transfer does not bypass those policies.

## Configuration

```
PUBLIC_BASE_URL=https://your-host
AUTH_GATEKEEPERS=cloudflare,google,github,clerk   # which gatekeepers may sign users in (order = button order)

# Optional: gatekeeper sign-in only (hide username/password).
DISABLE_PASSWORD_AUTH=true

# Optional: how many hours a browser sign-in lasts (default: until signed out).
SESSION_LIFETIME_HOURS=24
```

OAuth app credentials live on the **gatekeeper Workers**, not the backend. Register each gatekeeper's
OAuth app with its own redirect URI:

- Google: `${PUBLIC_BASE_URL}/gatekeeper/google/oauth`
- GitHub: `${PUBLIC_BASE_URL}/gatekeeper/github/oauth`
- Cloudflare: `${PUBLIC_BASE_URL}/gatekeeper/cloudflare/oauth`
- Clerk: `${PUBLIC_BASE_URL}/gatekeeper/clerk/oauth`

In local dev, `run-dev-server.ts` seeds each gatekeeper's `CLIENT_ID`/`CLIENT_SECRET` from
`GOOGLE_*` / `GITHUB_*` / `CLOUDFLARE_OAUTH_*` / `CLERK_OAUTH_*` shell vars, and passes
`CLERK_FRONTEND_API_URL` through to the Clerk gatekeeper.

### Clerk: sign-in only

The Clerk gatekeeper (`clerk`) signs users in through a Clerk instance acting as an OpenID Connect
provider, and does nothing else. Unlike the gatekeepers above, it has no capabilities to connect:
it offers no resources, so it never appears among the Workshop's connectors, and it refuses any
connect other than a sign-in. Besides its `CLIENT_ID`/`CLIENT_SECRET`, its Worker needs
`CLERK_FRONTEND_API_URL`, the Clerk instance's Frontend API URL; until all three are set, its
sign-in link shows a "not configured" page. Setup in the Clerk dashboard and the gatekeeper's
limits are in [its README](../packages/gatekeeper-clerk/README.md).

## Managing the sign-in account

A sign-in gatekeeper may name, as `VendorDescription.accountUrl`, the provider's own page where a
user manages the account they sign in with. The backend passes it on in
`AuthVendorInfo.accountUrl` when it is an `https` URL holding no user name or password, and the
user menu (`components/UserMenu`) links to it in a new tab: **Manage account** when one vendor has
such a page, and under each vendor's name, as in **Manage Clerk account**, when several do. The
link is offered to every signed-in user, whichever way their session was made. The Clerk
gatekeeper names its instance's Account Portal; see
[its README](../packages/gatekeeper-clerk/README.md#managing-the-account).

## How long a sign-in lasts

A sign-in, by password or through a gatekeeper, gives the browser a session token, and the provider
is not asked again while that token works. Three things end it:

- **Signing out.** `PublicApi.logout(token)` deletes the session, so the token signs nobody in
  again, wherever else it is held; the Workshop calls it when the user signs out. A connection
  already signed in with that token, in another tab say, stays open until it next reconnects, but
  can no longer enroll a device. A device enrolled earlier is a session of its own and stays signed
  in. Signing out while the server cannot be reached only forgets the token in that browser.
- **`SESSION_LIFETIME_HOURS`.** When set on the backend Worker, a session ends that many hours after
  the sign-in that made it, and the user signs in again. This is what bounds how long someone
  removed at the identity provider keeps their access. A connection is closed when the first
  session signed in on it ends, and the Workshop then shows the sign-in page. Unset, a session lasts
  until it is signed out.

  The limit is read when a token is presented and is not stored with the session. Setting or
  shortening it therefore also ends sessions made earlier, and raising or removing it lengthens
  every session that has not yet been refused: whatever deploys the backend has to keep sending the
  variable. A connection keeps the end it was given until it next reconnects: one open across a
  change, and one opened while the change is still deploying. A value that is not a positive number fails every `/api` request rather than letting
  sessions last forever.

  A native app's device session lasts 30 days at most, and never outlasts the session that enrolled
  the device: the limit counts from that session's sign-in, for a device enrolled before the limit
  was set as well. (For a device session made by an earlier release, which did not record that
  sign-in, it counts from the enrollment.) The end a device was given when it was enrolled stays
  its latest, whatever the limit is raised to afterwards.

- **A deployment admin.** From the admin page's Users tab an admin can sign a user out everywhere,
  which ends all of their sessions and closes their open connections at once, or block the account,
  which also refuses every later sign-in. See
  [admin-access.md](admin-access.md#acting-on-an-account).

The first two do not apply to a session Cloudflare Access owns, which is every sign-in made behind
Access. A session token from before Access was turned on is still accepted there, and follows both.

## Hosted MCP access

[Brandon AI](../packages/workshop-mcp/README.md) serves the Workshop’s tools at
`${PUBLIC_BASE_URL}/mcp`. The Workshop acts as the authorization server for this connection.
Password and gatekeeper sign-in both work, with no extra OAuth app, storage binding or secret
to configure. With `CF_ACCESS_AUD` set, the backend returns 404 for MCP and its OAuth endpoints.

1. The client discovers the protected resource and authorization server under `/.well-known/`.
   It registers at `/oauth/register` as a public client. Its id encodes the self-reported name
   and allowed callbacks. The Workshop revalidates these and never fetches client metadata.
2. The browser opens `/oauth/authorize`. After normal sign-in the user checks the account,
   unverified app name and destination. Only explicit consent issues a code. Cancel returns
   `access_denied`. Both responses carry the issuer and echo any supplied state. An invalid
   request never redirects. Callbacks must match registration exactly, except that HTTP
   loopback callbacks may change port. HTTPS and the Cursor app’s `cursor:` scheme are also
   accepted. Credentials and fragments are forbidden.
3. The client redeems the code once within 60 seconds at `/oauth/token`, with the same client id,
   exact callback and the verifier for its S256 PKCE challenge. The only resource is this
   Workshop’s `/mcp`. The user’s Durable Object stores only hashes of codes and bearer secrets.
4. The bearer token works only on `POST /mcp`. It grants access to the Workshop tools, which
   can propose changes and run chat agents but cannot accept changes or approve actions.
   A regular session token cannot call this endpoint. An MCP token cannot sign in through
   `/api`, enroll a device or reach the admin API.

The token lasts at most 30 days. It ends with the session that granted it, including on browser
logout, admin sign-out everywhere or blocking. `SESSION_LIFETIME_HOURS` counts from the original
sign-in. There is no refresh token. The user signs in and consents again.

## Storage / bindings

- `PendingLogin` (DO) — short-lived bridge between a gatekeeper login flow and the browser that
  started the attempt, reached via `ctx.exports` (no explicit binding) and named by the hash of the
  attempt's nonce. Stores the delivered token under the ticket's hash until `redeemLogin()` releases
  it (or, for a native app, `confirmLogin()` confirms it and the app's `receive()` consumes it); an
  alarm wipes an unreceived result after two minutes.

## Code layout

```
auth/
├── config.ts         # AUTH_GATEKEEPERS allowlist; password-auth toggle
├── auth-vendors.ts    # GATEKEEPER_<NAME> binding lookup helpers
└── login-flow.ts      # PendingLogin DO + LoginConnectCallbackImpl
```

Client-side: `ServerConfigContext` exposes `authVendors` and `passwordAuthEnabled`;
`components/auth/OAuthButtons` renders the sign-in options and takes the tab to the flow, leaving the
nonce in its sessionStorage; `ConnectHandoffPage` is the page the flow lands the tab on
(`redeemLogin(ticket, nonce)`).
