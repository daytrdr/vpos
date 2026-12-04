import { useState } from 'react'
import { Switch, useKumoToastManager } from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import { AGENT_HARNESSES, type AdminApi, type AgentHarness } from '@gadgets/workshop-shared/api'
import { rpcFailureDescription } from '../../rpcErrors'

/** Which agent harnesses users may run a turn in, beside Pi, which is always offered. */
export const AgentHarnessesCard = ({ admin, harnesses, onSaved }: {
  admin: RpcStub<AdminApi>
  /** The harnesses offered, as the server holds them. */
  harnesses: AgentHarness[]
  /** Receives the harnesses offered once a change is saved. */
  onSaved: (harnesses: AgentHarness[]) => void
}) => {
  const [saving, setSaving] = useState(false)
  const toasts = useKumoToastManager()
  const openCode = harnesses.includes('opencode')

  const save = async (enabled: boolean) => {
    setSaving(true)
    try {
      await admin.setAgentHarnessEnabled('opencode', enabled)
      onSaved(AGENT_HARNESSES.filter(harness =>
        harness === 'opencode' ? enabled : harnesses.includes(harness)))
    } catch (err) {
      toasts.add({
        title: 'Failed to save the agent harnesses',
        description: rpcFailureDescription(err),
        variant: 'error',
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="bg-kumo-elevated border border-kumo-line rounded-xl p-6">
      <h2 className="text-lg font-semibold text-kumo-strong mb-1">Agent harnesses</h2>
      <p className="text-sm text-kumo-subtle mb-5">
        The loop that runs an agent&rsquo;s turn. Pi, the Workshop&rsquo;s own, is always offered.
        Each harness uses the same models, tools and approvals; users pick one beside the model.
      </p>
      <div className="flex items-center gap-4">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-kumo-strong">Offer OpenCode</p>
          <p className="text-sm text-kumo-subtle mt-0.5">
            Runs the turn in OpenCode&rsquo;s agent loop. Turns that gadgets start stay on Pi.
          </p>
        </div>
        <Switch
          aria-label="Offer OpenCode"
          checked={openCode}
          disabled={saving}
          onCheckedChange={enabled => void save(enabled)}
        />
      </div>
    </div>
  )
}
