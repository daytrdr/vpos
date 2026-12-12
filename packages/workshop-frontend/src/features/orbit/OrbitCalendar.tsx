import { useState } from 'react'
import type { RpcStub } from 'capnweb'
import { Button } from '@cloudflare/kumo'
import { CalendarBlank } from '@phosphor-icons/react'
import type { OrbitState, Overseer } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import GatekeeperModal from '../../GatekeeperModal'
import { useGatekeeperVendors } from '../../useGatekeeperVendors'
import { OrbitMeetingCard } from './OrbitMeetingCard'

export const OrbitCalendar = ({ overseer, state }: { overseer: RpcStub<Overseer>; state: OrbitState }) => {
  const { authenticatedApi } = useAuthenticatedApi()
  const vendors = useGatekeeperVendors(authenticatedApi)
  const available = vendors.some(v => v.id === 'google' && !v.unavailable &&
    v.supportedResources.some(r => r.id === 'meeting-prep' && r.connectable !== false))
  const [choosing, choose] = useState(false)
  const [preview, showPreview] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const calendar = state.meetingPrep
  const disable = async () => {
    setSaving(true)
    setError(false)
    try {
      await overseer.setOrbitCalendar(null)
      showPreview(false)
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="space-y-3 rounded-xl border border-kumo-line p-4">
      <div className="flex items-start gap-3">
        <CalendarBlank className="shrink-0 text-kumo-brand" weight="duotone" size={22} />
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="font-medium">Meeting prep</h3>
          {calendar && <p className="break-words text-xs font-medium">{calendar.title} · Read only</p>}
          <p className="text-xs leading-relaxed text-kumo-subtle">
            {!available ? 'Ask your administrator to enable Google Calendar meeting prep.'
              : !calendar ? 'Connect one calendar to include your next meeting in the daily brief. No email or event changes.'
                : state.settings.dailyBrief ? 'Your latest brief checks this calendar when you open it.'
                  : 'Preview your next meeting here. Set up a daily brief to see it in chat.'}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {calendar && available && <Button size="sm" onClick={() => showPreview(!preview)} aria-expanded={preview}>
          {preview ? 'Hide preview' : 'Preview meeting'}
        </Button>}
        {available && <Button size="sm" disabled={saving} onClick={() => choose(true)}>
          {calendar ? 'Change calendar' : 'Connect and turn on'}
        </Button>}
        {calendar && <Button size="sm" variant="ghost" disabled={saving} onClick={() => void disable()}>Turn off</Button>}
      </div>
      {error && <p role="alert" className="text-xs text-kumo-danger">Could not turn off meeting prep. Please retry.</p>}
      {preview && available && calendar && <OrbitMeetingCard key={calendar.id} overseer={overseer}
        calendar={calendar} timeZone={state.settings.dailyBrief?.timeZone ?? state.settings.timeZone} preview />}
      {choosing && <GatekeeperModal open ownsWorkspace getOverseer={() => overseer} onClose={() => choose(false)}
        initialVendorId="google" initialResourceTypeId="meeting-prep" lockToInitialResource
        onCreated={async (connection, id) => {
          await overseer.setOrbitCalendar(id)
          connection[Symbol.dispose]()
          setError(false)
          showPreview(true)
        }} />}
    </section>
  )
}
