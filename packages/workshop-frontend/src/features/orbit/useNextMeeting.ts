import { useEffect, useState } from 'react'
import type { RpcPromise, RpcStub } from 'capnweb'
import type { GatekeeperClient, Overseer } from '@gadgets/workshop-shared/api'
import type { GoogleMeeting, GoogleMeetingSession } from '../../../../gatekeeper-google/src/meeting-types'

// The server accepts only an owner-created Google meeting-prep binding for this id.
const readMeeting = async (overseer: RpcStub<Overseer>, id: number) => {
  using gatekeeper = overseer.getGatekeeperById(id) as RpcPromise<GatekeeperClient<GoogleMeetingSession>>
  using session = gatekeeper.openSession()
  return await session.nextMeeting()
}

type Result = GoogleMeeting | null | 'unavailable' | 'expired'

export const useNextMeeting = (overseer: RpcStub<Overseer>, id: number, expires = Infinity) => {
  const [result, setResult] = useState<{ connection: RpcStub<Overseer>; value: Result }>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let generation = 0
    let timer: number | undefined
    const refresh = async () => {
      const current = ++generation
      window.clearTimeout(timer)
      setResult(undefined)
      if (document.hidden) return
      const now = Date.now()
      if (now >= expires) {
        setResult({ connection: overseer, value: 'expired' })
        return
      }
      const value = await readMeeting(overseer, id).catch(() => 'unavailable' as const)
      if (current !== generation) return
      const end = Math.min(expires, value && value !== 'unavailable' ? value.start.getTime() : Infinity)
      if (Date.now() < end) setResult({ connection: overseer, value })
      timer = window.setTimeout(refresh, Math.max(1000, Math.min(300000, end - Date.now())))
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      generation++
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [overseer, id, expires, attempt])
  return { meeting: result?.connection === overseer ? result.value : undefined, refresh: () => retry(n => n + 1) }
}
