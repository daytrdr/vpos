import { useEffect, useState } from 'react'
import { Button } from '@cloudflare/kumo'
import { useAuthenticatedApi } from '../../AuthContext'
import { UnreadStateBridge } from '../../features/notifications/UnreadStateBridge'
import { rpcFailureDescription } from '../../rpcErrors'
import { OrbitWorkspace, type OrbitWorkspaceProps } from './OrbitWorkspace'

const Loading = () => <p role="status" className="p-6 text-sm text-kumo-subtle">Opening Orbit…</p>

export const OrbitPage = () => {
  const { authenticatedApi, isCurrentUserConfirmed } = useAuthenticatedApi()
  const [result, setResult] = useState<{ api: typeof authenticatedApi; workspace?: OrbitWorkspaceProps; error?: string }>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!isCurrentUserConfirmed) return
    let stale = false
    authenticatedApi.getOrbitWorkspace().then(workspace => {
      if (!stale) setResult({ api: authenticatedApi, workspace })
    }, error => {
      const failed = { api: authenticatedApi, error: rpcFailureDescription(error) ?? 'Unable to open Orbit.' }
      // An open workspace outlives a failed refresh.
      if (!stale) setResult(current => current?.api === authenticatedApi && current.workspace ? current : failed)
    })
    return () => { stale = true }
  }, [authenticatedApi, isCurrentUserConfirmed, attempt])
  // The admin may have changed what Orbit can run on, perhaps in another tab.
  useEffect(() => {
    const refresh = () => retry(v => v + 1)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])

  if (!isCurrentUserConfirmed || result?.api !== authenticatedApi) return <Loading />
  if (!result.workspace) return (
    <div role="alert" className="p-6 text-sm">{result.error} <Button onClick={() => retry(v => v + 1)}>Retry</Button></div>
  )
  return (
    <UnreadStateBridge authenticatedApi={authenticatedApi} scope={{ workspaceId: result.workspace.id }}>
      <OrbitWorkspace key={result.workspace.id} {...result.workspace} />
    </UnreadStateBridge>
  )
}
