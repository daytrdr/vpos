# Gatekeeper Clerk

Signs users in to the Workshop through a [Clerk](https://clerk.com) instance, and does nothing
else. Clerk acts as an OAuth 2.0 / OpenID Connect provider (an "OAuth application" in the Clerk
dashboard); when `clerk` is in the deployment's `AUTH_GATEKEEPERS` allowlist, "Continue with Clerk"
appears on the login page ("Sign in to <site name>" when it is the only way to sign in), and the
user's Workshop account is the email address Clerk has verified for them.

It is a sign-in gatekeeper only. Clerk holds no data for an agent to read, so the gatekeeper offers
no resources: the Workshop leaves it off the Connectors page and the admin Gatekeepers panel, and
the gatekeeper refuses any connect that is not a sign-in. See
[docs/oauth-signin.md](../../docs/oauth-signin.md) for how sign-in through a gatekeeper works.

A sign-in is the authorization code flow with PKCE (S256), asking for the scopes `openid` and
`email`. The gatekeeper authenticates to Clerk's token endpoint with HTTP Basic
(`client_secret_basic`), then asks the instance's `/oauth/userinfo` endpoint who signed in, and
believes the answer only when it names the user of the ID token the code exchange returned, a token
issued by this instance to this application and not expired. The ID token's signature is not
checked: it is read from the token endpoint's own answer over TLS and never from the browser. It
hands the Workshop the email only when `email_verified` is exactly `true`; otherwise the Workshop is
told the user has no verified email, and the sign-in fails. The same goes for an address that is
not one plain mailbox at a domain, or that holds Clerk's test subaddress `+clerk_test`. ASCII
letters in the address are lower-cased, so one mailbox always names one account.

## Setting up Clerk

Create an OAuth application on the Clerk instance whose users should sign in:

1. Open [OAuth applications](https://dashboard.clerk.com/~/oauth-applications) in the Clerk
   dashboard, select **Add application**, then **Create OAuth application**.
2. Enter a name, select the scopes `openid` and `email`, and select **Add**.
3. Copy the **Client Secret** the dialog then shows. Clerk shows it only once.
4. In the application's settings, copy the **Client ID** under **Application credentials**, and add
   `$PUBLIC_BASE_URL/gatekeeper/clerk/oauth` under **Redirect URIs**.
5. Leave **Public** off: this is a confidential client, with a secret. **Require PKCE** may stay
   on, since the gatekeeper always sends an S256 challenge. The consent screen, on by default, may
   also stay on.

The instance's **Frontend API URL** is on the dashboard's [API keys](https://dashboard.clerk.com/~/api-keys)
page.

Use a production Clerk instance for a live deployment, and leave its test mode off. In test mode,
which a development instance has on by default, Clerk marks any `+clerk_test` address verified
with a fixed code and no email. The gatekeeper refuses those addresses whatever the instance; a
development instance is for trying the sign-in out.

## Settings

| Name | Kind | Value |
|---|---|---|
| `CLIENT_ID` | Secret | The OAuth application's Client ID. |
| `CLIENT_SECRET` | Secret | The OAuth application's Client Secret. |
| `CLERK_FRONTEND_API_URL` | Variable | The instance's Frontend API URL: an `https` origin with no path, such as `https://clerk.example.com` for a production instance or `https://verb-noun-00.clerk.accounts.dev` for a development one. |
| `CLERK_ACCOUNT_URL` | Variable, optional | The page users manage their Clerk account on; see [Managing the account](#managing-the-account). Unset, the instance's Account Portal. |

`BASE_URL` is set by the deployment, as for every gatekeeper. The deploy wizard asks for the first
three. Until all three are set, and the URL is an `https` origin, the sign-in link shows a "Clerk
sign-in is not configured" page.

## Turning sign-in on

On the backend Worker, add `clerk` to `AUTH_GATEKEEPERS` (for example `AUTH_GATEKEEPERS=clerk`, or
`google,clerk` beside other providers; the order is the order of the buttons). To offer Clerk sign-in
only, also set `DISABLE_PASSWORD_AUTH=true`.

## Local development

Set these in your shell or the root `.dev.vars`:

```
AUTH_GATEKEEPERS=clerk
CLERK_OAUTH_CLIENT_ID=...
CLERK_OAUTH_CLIENT_SECRET=...
CLERK_FRONTEND_API_URL=https://verb-noun-00.clerk.accounts.dev
```

`pnpm dev-server` maps `CLERK_OAUTH_CLIENT_ID` and `CLERK_OAUTH_CLIENT_SECRET` into the Worker's
`CLIENT_ID` and `CLIENT_SECRET`, and passes `CLERK_FRONTEND_API_URL` through. Add `http://localhost:8787/gatekeeper/clerk/oauth` to the OAuth
application's Redirect URIs.

## Managing the account

A signed-in user's menu in the Workshop has a **Manage account** link (**Manage Clerk account**
where another sign-in provider has an account page too), which opens the user profile page of the
instance's [Account Portal](https://clerk.com/docs/guides/account-portal/overview) in a new tab. That page is Clerk's own: the user's email addresses, connected accounts (Google, GitHub
and the like), passkeys, and the devices they are signed in on. Which ways of signing in Clerk
offers there, and on its sign-in page, is the instance's configuration in the Clerk dashboard; the
gatekeeper reads only the verified email of whoever Clerk signed in.

By default the link is derived from `CLERK_FRONTEND_API_URL`: `https://accounts.example.com/user`
for a production instance at `https://clerk.example.com`, and
`https://verb-noun-00.accounts.dev/user` for a development one. A Frontend API served under any
other name, or on a port of its own, gets no link.

An instance with its [Account Portal turned off](https://clerk.com/docs/guides/account-portal/disable-account-portal)
has no page there. Set `CLERK_ACCOUNT_URL` to the `https` URL of the page that replaces it, or to
`none` to show no link; once set, any value that is not an `https` URL shows no link, and so does
a URL that holds a user name or password, which the Workshop will not hand to browsers. Set it where
the deployment keeps this Worker's variables, since a deploy replaces whatever the Cloudflare
dashboard holds: for a deployment made with the starter, under `gatekeepers.clerk.vars` in
`deployment.jsonc`, beside `CLERK_FRONTEND_API_URL`.

## What it keeps

Nothing past the sign-in. Each sign-in is one `SignInAttempt` Durable Object, holding the Workshop's
callback, the handshake's nonce and the PKCE verifier; it deletes itself when the sign-in finishes or
fails, or an hour after it began. Clerk's access token is used for the one userinfo request and
never stored, and the account handed to the Workshop holds only Clerk's user ID and the verified
email. There is nothing to refresh, reconnect or revoke.

## Limits

- **Clerk owns only the moment of sign-in.** Afterwards the Workshop issues its own session, so
  banning or deleting a user in Clerk, or revoking their Clerk session, does not end a Workshop
  session they already have. Set `SESSION_LIFETIME_HOURS` on the backend to bound how long that
  session lasts before the user must come back through Clerk. To end it at once, sign the user
  out everywhere, or block them, from the admin page's Users tab.
- **Password accounts don't carry over.** A Clerk sign-in names its account by email, and a
  username/password account's name cannot contain `@`, so the two are always separate accounts.
  An admin who signs in with Clerk must be listed in the backend's `ADMINS` by email.
- **An email-named account carries over only if its name is lower-case.** An account made through
  Cloudflare Access or another sign-in gatekeeper is named by the email that method reported, and
  a Clerk sign-in with the same address reaches it. The Workshop compares account names exactly,
  though, and this gatekeeper lower-cases ASCII letters, so an existing account whose name holds
  a capital letter (`Ada@example.com`) is not reached: that user gets a new account, or none while
  sign-ups are closed.
- **Who may sign up is decided in two places.** Clerk's own sign-up restrictions decide who can
  have a Clerk account; the Workshop's "signups enabled" admin setting still decides whether a
  first sign-in may create a Workshop account.
- **Only a verified email signs in.** A Clerk user whose primary email Clerk has not verified cannot
  sign in.

## Tests

```
pnpm --filter @gadgets/clerk-gatekeeper test:run
```

runs the unit tests and the workerd suite, which drives whole sign-ins against a fake Clerk.
`packages/integration-tests/__tests__/clerk-signin.test.ts` signs in through the real Workshop with
this gatekeeper's deployed build.
