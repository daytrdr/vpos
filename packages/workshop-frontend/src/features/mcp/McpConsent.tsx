import { Button } from '@cloudflare/kumo'
import { useEffect, useState } from 'react'
import type { AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { parseMcpAuthorization } from '@gadgets/workshop-shared/mcp-oauth'

type ConsentApi = Pick<AuthenticatedApi, 'whoami' | 'authorizeMcp'>

/** The account and request on screen must be the ones that receive the decision. */
export const McpConsent = ({ api, onRedirect }: {
  api: ConsentApi
  onRedirect: (url: string) => void
}) => {
  const { search, origin } = window.location
  const request = window.top === window.self && parseMcpAuthorization(search, origin)
  const valid = !!request
  const [identity, setIdentity] = useState<{ api: ConsentApi; account: string | null } | null>(null)
  const [working, setWorking] = useState(false)
  const [failed, setFailed] = useState(false)
  const account = identity?.api === api ? identity.account : undefined

  useEffect(() => {
    if (!valid) return
    let current = true
    api.whoami().then(user => {
      if (current) setIdentity({ api, account: user.type === 'user' ? `${user.name} (${user.id})` : null })
    }).catch(() => {
      if (current) setIdentity({ api, account: null })
    })
    return () => { current = false }
  }, [api, valid])

  const decide = async (allow: boolean) => {
    if (!request || !account || working) return
    setWorking(true)
    try {
      onRedirect(await api.authorizeMcp(search, allow))
    } catch {
      setFailed(true)
      setWorking(false)
    }
  }

  const callback = request && new URL(request.grant.redirectUri)
  return (
    <main className="flex h-full overflow-auto bg-kumo-base p-6 text-kumo-default">
      <div className="m-auto flex max-w-md flex-col gap-4 text-sm">
        <h1 className="text-xl font-semibold">Connect an app to the Workshop?</h1>
        {!request || !callback ? (
          <p role="alert" className="text-kumo-danger">
            This connection request is invalid. Start again from your app in a separate browser tab.
          </p>
        ) : (
          <>
            <p className="wrap-anywhere">
              <strong><bdi>{request.clientName}</bdi></strong> wants to connect through Brandon AI.
              The app provided this name. Its identity is unverified.
            </p>
            <p className="wrap-anywhere">
              You’ll return to <strong><bdi>{callback.protocol === 'cursor:' ? 'cursor:' : ''}{callback.host}</bdi></strong>.
              Continue only if you started this connection and trust that destination.
            </p>
            <p>
              The app can read your workspaces and chats, propose changes, and use your chat agents.
              Agent runs can incur costs. The app cannot accept changes or approve actions.
            </p>
            {account === null || failed ? (
              <p role="alert" className="text-kumo-danger">Couldn’t confirm this request. Start again from the app.</p>
            ) : (
              <p className="wrap-anywhere text-kumo-subtle">
                {account ? <>Signed in as <bdi>{account}</bdi></> : 'Checking your account…'}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button disabled={!account || working || failed} onClick={() => { void decide(false) }}>Cancel</Button>
              <Button variant="primary" disabled={!account || working || failed} onClick={() => { void decide(true) }}>Allow</Button>
            </div>
          </>
        )}
      </div>
    </main>
  )
}
