import { Button } from '@cloudflare/kumo'
import { ArrowClockwise, ArrowUpRight, CalendarCheck, Paperclip } from '@phosphor-icons/react'
import { Link } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import type { OrbitState, Overseer } from '@gadgets/workshop-shared/api'
import { useNextMeeting } from './useNextMeeting'

export const OrbitMeetingCard = ({ overseer, calendar, timeZone, preview, expires }: {
  overseer: RpcStub<Overseer>
  calendar: NonNullable<OrbitState['meetingPrep']>
  timeZone?: string
  preview?: boolean
  expires?: number
}) => {
  const { meeting, refresh } = useNextMeeting(overseer, calendar.id, expires)
  if (meeting === 'expired') return null
  if (meeting === 'unavailable') return (
    <p role="status" className="mt-3 break-words rounded-xl bg-kumo-warning-tint p-3 text-sm">
      Couldn’t check Google Calendar · {calendar.title}.{' '}
      <Link className="text-kumo-link underline" to="/gatekeepers">Check your connection</Link>{' '}
      <Button size="xs" onClick={refresh}>Retry</Button>
    </p>
  )
  if (!meeting) return preview
    ? <p role="status" className="text-xs text-kumo-subtle">{meeting === null
      ? 'No upcoming meetings in the next 24 hours.' : 'Checking your calendar…'}</p>
    : null

  const { start, end, title, url, agenda, materials } = meeting
  const time = new Intl.DateTimeFormat(undefined, {
    timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  })
  const topics = agenda.filter(line => !line.endsWith('?'))
  const questions = agenda.filter(line => line.endsWith('?'))
  return (
    <section aria-label="Next meeting" className="mt-3 w-full space-y-4 break-words rounded-2xl border border-kumo-line bg-kumo-elevated p-4 text-sm">
      <div>
        <div className="flex items-center gap-2 text-xs font-medium text-kumo-subtle">
          <CalendarCheck weight="duotone" size={18} className="shrink-0 text-kumo-brand" />
          <span className="min-w-0 flex-1">Up next · {calendar.title}</span>
          <Button shape="square" variant="ghost" size="xs" icon={ArrowClockwise} aria-label="Refresh meeting" onClick={refresh} />
        </div>
        <h3 className="mt-2 text-base font-semibold leading-snug">{title}</h3>
        <p className="mt-1 text-xs text-kumo-subtle">{time.formatRange(start, end)}</p>
      </div>
      <div>
        <h4 className="font-medium">{topics.length ? 'Agenda from the invitation' : 'Suggested agenda'}</h4>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-kumo-subtle">
          {topics.length ? topics.map((line, i) => <li key={i}>{line}</li>) : <>
            <li>Agree on the outcome for {title}.</li>
            <li>Review open decisions, then assign next steps.</li>
          </>}
        </ul>
      </div>
      <div>
        <h4 className="font-medium">Questions to resolve</h4>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-kumo-subtle">
          {questions.map((line, i) => <li key={i}>{line}</li>)}
          {!questions.length && <li>What needs a decision on “{topics[0] ?? title}”?</li>}
          <li>Who will follow up, and by when?</li>
        </ul>
      </div>
      <div className="flex flex-wrap gap-3 border-t border-kumo-line pt-3 text-xs font-medium text-kumo-link">
        <a href={url} rel="noopener noreferrer" target="_blank">Open event <ArrowUpRight className="inline" /></a>
        {materials.map((file, i) => (
          <a key={i} href={file.url} rel="noopener noreferrer" target="_blank"><Paperclip className="inline" /> {file.title}</a>
        ))}
      </div>
    </section>
  )
}
