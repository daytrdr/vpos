import { useEffect, useState } from 'react'
import { Button, useKumoToastManager } from '@cloudflare/kumo'
import { Link } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import type { BoundHookInfo, Overseer } from '@gadgets/workshop-shared/api'
import { HookToggle, hookToggleFailureToast } from '../../components/HookToggle'
import { useActionEntries } from '../../useActions'
import { rpcFailureDescription } from '../../rpcErrors'

export const OrbitRoutines = ({ overseer }: { overseer: RpcStub<Overseer> }) => {
  const [routines, setRoutines] = useState<BoundHookInfo[]>()
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)
  const [pending, setPending] = useState<number>()
  const toasts = useKumoToastManager()
  useActionEntries(overseer, entry => { if (entry.type === 'bindHook') refresh(v => v + 1) })
  useEffect(() => {
    let cancelled = false
    overseer.listHooks().then(hooks => {
      if (!cancelled) {
        setRoutines(hooks.filter(h => h.vendorId === 'scheduler'))
        setError('')
      }
    }, err => { if (!cancelled) setError(rpcFailureDescription(err) ?? 'Please try again.') })
    return () => { cancelled = true }
  }, [overseer, revision])

  const toggle = async (id: number, enabled: boolean) => {
    setPending(id)
    try {
      if (enabled) await overseer.enableHook(id)
      else await overseer.disableHook(id)
    } catch (err) {
      toasts.add(hookToggleFailureToast(enabled, err))
    } finally {
      setPending(undefined)
      refresh(v => v + 1)
    }
  }
  return (
    <section className="space-y-3 text-sm">
      <h3 className="font-semibold">Custom routines</h3>
      {error ? <div role="alert">{error} <Button size="xs" onClick={() => refresh(v => v + 1)}>Retry</Button></div>
        : !routines ? <p>Loading routines…</p> : routines.map(routine => (
          <div key={routine.id} className="flex items-center gap-4">
            <div className="min-w-0 flex-1 break-words">
              <div className="font-medium">{routine.description.title}</div>
              <p className="text-xs text-kumo-subtle">{routine.description.description}</p>
            </div>
            <HookToggle hookTitle={routine.description.title} enabled={routine.enabled} pending={pending !== undefined}
              onToggle={enabled => void toggle(routine.id, enabled)} />
          </div>
        ))}
      <p className="text-xs leading-5 text-kumo-subtle">
        Connect <Link to="/gatekeepers" className="text-kumo-link underline">Scheduled Tasks</Link> if available.
        Ask for reminders or recurring work in chat, including your time zone. Enable each routine here after review.
      </p>
    </section>
  )
}
