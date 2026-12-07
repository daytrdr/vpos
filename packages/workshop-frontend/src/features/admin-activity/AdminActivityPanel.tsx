import { useEffect, useId, useRef, useState } from 'react'
import { Button, Collapsible, Empty, Loader, Select, Table, useKumoToastManager } from '@cloudflare/kumo'
import { ArrowsClockwise, ChartBar } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import { ADMIN_ACTIVITY_KINDS } from '@gadgets/workshop-shared/api'
import type { AdminActivityPerson, AdminActivityReport, AdminApi, AdminFormat } from '@gadgets/workshop-shared/api'
import { formatFullTimestamp } from '../../utils/formatTimestamp'
import { logRpcFailure, rpcFailureDescription } from '../../rpcErrors'
import { ActivityTrendChart, dayName } from './ActivityTrendChart'
import {
  ACTIVITY_KIND_LABELS, ACTIVITY_RANGES, MAIN_SERIES, isEmptyReport, outputLabel, seriesByDay,
  seriesLabel, seriesTotal, type ActivityRange, type ActivitySeries,
} from './activityReport'

const CARD = 'bg-kumo-elevated border border-kumo-line rounded-xl p-6'
const TILE = 'bg-kumo-elevated border border-kumo-line rounded-xl p-4'
const NUMBER = new Intl.NumberFormat('en')
const PERCENT = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 0 })

// The kinds the people table and the daily table give a column each, beside active people.
const TABLE_KINDS = ['signIn', 'workspaceCreated', 'chatStarted', 'messageSent', 'gadgetCreated'] as const

// The answer to one load of the report, for the request it answered (see `request` below), with
// the pages of people loaded after it appended.
type Answer = { request: string } & ({ report: AdminActivityReport } | { failed: true })

type AdminActivityPanelProps = {
  admin: RpcStub<AdminApi>
  /** The deployment's promoted output formats, which name what was created. */
  formats: readonly AdminFormat[]
}

const SummaryFigures = ({ report }: { report: AdminActivityReport }) => (
  <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
    {MAIN_SERIES.map((series) => (
      <div key={series} className={TILE}>
        <dt className="text-sm text-kumo-subtle">{seriesLabel(series)}</dt>
        <dd className="mt-1 text-2xl font-semibold tabular-nums text-kumo-default">
          {NUMBER.format(seriesTotal(report, series))}
        </dd>
      </div>
    ))}
  </dl>
)

const TrendCard = ({ report }: { report: AdminActivityReport }) => {
  const [series, setSeries] = useState<ActivitySeries>('activeUsers')
  const heading = useId()
  const label = seriesLabel(series)
  return (
    <section className={CARD} aria-labelledby={heading}>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h3 id={heading} className="text-lg font-semibold text-kumo-strong">Daily trend</h3>
          <p className="text-sm text-kumo-subtle">
            {series === 'activeUsers'
              ? 'People who did anything counted, each UTC day.'
              : `${label}, each UTC day.`}
          </p>
        </div>
        <div className="w-56">
          <Select<ActivitySeries>
            label="Show"
            value={series}
            onValueChange={(value) => { if (value !== null) setSeries(value) }}
            renderValue={seriesLabel}
          >
            {MAIN_SERIES.map((option) => (
              <Select.Option key={option} value={option}>{seriesLabel(option)}</Select.Option>
            ))}
          </Select>
        </div>
      </div>
      <ActivityTrendChart
        label={label}
        days={report.byDay.map(({ day }, index) => ({ day, value: seriesByDay(report, series)[index]! }))}
      />
      <Collapsible.Root className="mt-4">
        <Collapsible.Trigger className="text-sm text-kumo-brand">Daily figures</Collapsible.Trigger>
        <Collapsible.Panel>
          <div className="mt-2 overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Day (UTC)</Table.Head>
                  <Table.Head className="text-right">Active people</Table.Head>
                  {TABLE_KINDS.map((kind) => (
                    <Table.Head key={kind} className="text-right">{ACTIVITY_KIND_LABELS[kind]}</Table.Head>
                  ))}
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {report.byDay.toReversed().map(({ day, activeUsers, counts }) => (
                  <Table.Row key={day}>
                    <Table.Cell className="whitespace-nowrap"><time dateTime={day}>{dayName(day)}</time></Table.Cell>
                    <Table.Cell className="text-right tabular-nums">{NUMBER.format(activeUsers)}</Table.Cell>
                    {TABLE_KINDS.map((kind) => (
                      <Table.Cell key={kind} className="text-right tabular-nums">{NUMBER.format(counts[kind])}</Table.Cell>
                    ))}
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        </Collapsible.Panel>
      </Collapsible.Root>
    </section>
  )
}

const CreatedCard = ({ report, formats }: { report: AdminActivityReport; formats: readonly AdminFormat[] }) => {
  const heading = useId()
  const total = report.totals.gadgetCreated
  const listed = report.gadgetsByOutput.reduce((sum, { count }) => sum + count, 0)
  return (
    <section className={CARD} aria-labelledby={heading}>
      <h3 id={heading} className="text-lg font-semibold text-kumo-strong">What was created</h3>
      <p className="mb-4 text-sm text-kumo-subtle">Gadgets created, by what each produces.</p>
      {total === 0
        ? <p className="text-sm text-kumo-subtle">No gadgets were created in this window.</p>
        : (
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Format</Table.Head>
                <Table.Head className="text-right">Created</Table.Head>
                <Table.Head className="w-2/5">Share</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {report.gadgetsByOutput.map(({ output, count }) => (
                <Table.Row key={output ?? ''}>
                  <Table.Cell className="break-words">{outputLabel(output, formats)}</Table.Cell>
                  <Table.Cell className="text-right tabular-nums">{NUMBER.format(count)}</Table.Cell>
                  <Table.Cell>
                    <span className="flex items-center gap-2">
                      <span aria-hidden="true" className="h-2 min-w-0 flex-1 rounded-full bg-kumo-fill">
                        <span className="block h-full rounded-full bg-kumo-brand" style={{ width: `${(count / total) * 100}%` }} />
                      </span>
                      <span className="w-10 text-right text-sm tabular-nums text-kumo-subtle">{PERCENT.format(count / total)}</span>
                    </span>
                  </Table.Cell>
                </Table.Row>
              ))}
              {listed < total && (
                <Table.Row>
                  <Table.Cell className="text-kumo-subtle">Other formats</Table.Cell>
                  <Table.Cell className="text-right tabular-nums">{NUMBER.format(total - listed)}</Table.Cell>
                  <Table.Cell />
                </Table.Row>
              )}
            </Table.Body>
          </Table>
        )}
    </section>
  )
}

const AllActivityCard = ({ report }: { report: AdminActivityReport }) => {
  const heading = useId()
  return (
    <section className={CARD} aria-labelledby={heading}>
      <h3 id={heading} className="text-lg font-semibold text-kumo-strong">All activity</h3>
      <p className="mb-4 text-sm text-kumo-subtle">Everything counted in this window, by kind.</p>
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.Head>Activity</Table.Head>
            <Table.Head className="text-right">Count</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {ADMIN_ACTIVITY_KINDS.map((kind) => (
            <Table.Row key={kind}>
              <Table.Cell>{ACTIVITY_KIND_LABELS[kind]}</Table.Cell>
              <Table.Cell className="text-right tabular-nums">{NUMBER.format(report.totals[kind])}</Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
    </section>
  )
}

const PersonRow = ({ person }: { person: AdminActivityPerson }) => (
  <Table.Row>
    <Table.Cell className="min-w-48">
      {person.user
        ? (
          <>
            <span className="block break-words text-sm text-kumo-default">{person.user.name || person.user.id}</span>
            <span className="block break-all font-mono text-xs text-kumo-subtle">{person.user.id}</span>
          </>
        )
        : (
          <>
            <span className="block text-sm text-kumo-default">Not yet in the directory</span>
            <span className="block break-all font-mono text-xs text-kumo-subtle" title="The account’s internal id">
              {person.account}
            </span>
          </>
        )}
    </Table.Cell>
    {TABLE_KINDS.map((kind) => (
      <Table.Cell key={kind} className="text-right tabular-nums">{NUMBER.format(person.counts[kind])}</Table.Cell>
    ))}
    <Table.Cell className="text-right font-semibold tabular-nums">{NUMBER.format(person.total)}</Table.Cell>
    <Table.Cell className="whitespace-nowrap text-sm text-kumo-subtle">
      <time dateTime={person.lastActive.toISOString()} title={person.lastActive.toISOString()}>
        {formatFullTimestamp(person.lastActive)}
      </time>
    </Table.Cell>
  </Table.Row>
)

/**
 * The admin Activity tab: what people did on the deployment over the last 7, 30 or 90 UTC days, as
 * counted since the deployment began keeping the activity report: summary figures, a daily trend,
 * what was created by output format, every kind of activity, and the people active, most active
 * first and a page at a time.
 */
export const AdminActivityPanel = ({ admin, formats }: AdminActivityPanelProps) => {
  const toasts = useKumoToastManager()
  const heading = useId()
  const peopleHeading = useId()
  const [range, setRange] = useState<{ days: ActivityRange; loads: number }>({ days: 30, loads: 0 })
  // Everything a load depends on, so that an answer to an earlier one is told apart.
  const request = JSON.stringify([range.days, range.loads])
  const [answer, setAnswer] = useState<Answer | null>(null)
  const [loadingMoreFor, setLoadingMoreFor] = useState<string | null>(null)

  const { days } = range
  useEffect(() => {
    let current = true
    admin.getActivityReport({ days }).then(
      (report) => { if (current) setAnswer({ request, report }) },
      (err: unknown) => {
        if (!current) return
        logRpcFailure('Failed to load the activity report:', err)
        setAnswer({ request, failed: true })
      },
    )
    return () => { current = false }
  }, [admin, days, request])

  // A report shown stays, dimmed, until the load that replaces it answers.
  const report = answer !== null && 'report' in answer ? answer.report : null
  const busy = answer?.request !== request
  const failed = answer !== null && 'failed' in answer && !busy
  const loadingMore = loadingMoreFor === request
  const reload = () => setRange((shown) => ({ ...shown, loads: shown.loads + 1 }))

  // Load more is gone once the last page is in, and a browser drops the focus of a removed
  // control, so focus then goes to the people table, unless it has gone elsewhere since.
  const peopleTable = useRef<HTMLDivElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  useEffect(() => {
    if (loadingMore || !refocus.current) return
    refocus.current = false
    const focused = document.activeElement
    if (focused !== document.body && !(focused instanceof HTMLButtonElement && focused.disabled)) return
    const more = moreButton.current
    ;(more && !more.disabled ? more : peopleTable.current)?.focus()
  }, [loadingMore])

  const loadMore = async () => {
    if (report?.nextCursor === undefined || busy || loadingMore) return
    const cursor = report.nextCursor
    refocus.current = true
    setLoadingMoreFor(request)
    try {
      const page = await admin.getActivityReport({ days, cursor })
      // Appended only to the report it follows: a change of range or a reload has replaced that.
      setAnswer((shown) => shown !== null && 'report' in shown && shown.request === request
        && shown.report.nextCursor === cursor
        ? { request, report: { ...shown.report, people: [...shown.report.people, ...page.people], nextCursor: page.nextCursor } }
        : shown)
    } catch (err) {
      logRpcFailure('Failed to load more people:', err)
      toasts.add({ title: 'Couldn’t load more people', description: rpcFailureDescription(err), variant: 'error' })
    } finally {
      setLoadingMoreFor((loading) => loading === request ? null : loading)
    }
  }

  return (
    <section className="space-y-6" aria-labelledby={heading}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-72">
          <h2 id={heading} className="text-lg font-semibold text-kumo-strong">Activity</h2>
          <p className="mt-0.5 text-sm text-kumo-subtle">
            What people do on this deployment, counted by UTC day: signing in, creating workspaces,
            chatting, and building gadgets. Counts only; no titles or messages. Counting began when
            this report was deployed, and nothing before that is counted.
          </p>
        </div>
        <div className="flex items-end gap-2">
          <div className="w-36">
            <Select<ActivityRange>
              label="Range"
              value={days}
              onValueChange={(value) => { if (value !== null) setRange((shown) => ({ ...shown, days: value })) }}
              renderValue={(value) => `Last ${value} days`}
            >
              {ACTIVITY_RANGES.map((option) => (
                <Select.Option key={option} value={option}>Last {option} days</Select.Option>
              ))}
            </Select>
          </div>
          <Button
            variant="secondary"
            size="sm"
            icon={ArrowsClockwise}
            loading={busy && report !== null}
            disabled={busy}
            onClick={reload}
          >
            Refresh
          </Button>
        </div>
      </div>

      {report === null && !failed && (
        <div className="flex justify-center py-16">
          <Loader size="lg" />
        </div>
      )}
      {failed && (
        <div className={`${CARD} text-center`}>
          <p role="alert" className="text-sm text-kumo-danger">Couldn’t load the activity report.</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={reload}>Retry</Button>
        </div>
      )}
      {report !== null && !failed && (
        <div className={`space-y-6${busy ? ' opacity-60' : ''}`} aria-busy={busy}>
          {isEmptyReport(report)
            ? (
              <div className={CARD}>
                <Empty
                  icon={<ChartBar size={32} />}
                  title={`No activity in the last ${report.days} days`}
                  description="Activity is counted from the day this report was deployed. Nothing earlier is counted, so a new report starts empty and fills as people use the deployment."
                />
              </div>
            )
            : (
              <>
                <SummaryFigures report={report} />
                <TrendCard report={report} />
                <div className="grid items-start gap-6 lg:grid-cols-2">
                  <CreatedCard report={report} formats={formats} />
                  <AllActivityCard report={report} />
                </div>
                <section className={CARD} aria-labelledby={peopleHeading}>
                  <h3 id={peopleHeading} className="text-lg font-semibold text-kumo-strong">People</h3>
                  <p className="mb-4 text-sm text-kumo-subtle">
                    {NUMBER.format(report.activeUsers)} {report.activeUsers === 1 ? 'person' : 'people'} active
                    in the last {report.days} days, most active first.
                  </p>
                  <div ref={peopleTable} tabIndex={-1} className="overflow-x-auto outline-none">
                    <Table>
                      <Table.Header>
                        <Table.Row>
                          <Table.Head>Person</Table.Head>
                          {TABLE_KINDS.map((kind) => (
                            <Table.Head key={kind} className="text-right">{ACTIVITY_KIND_LABELS[kind]}</Table.Head>
                          ))}
                          <Table.Head className="text-right">All activity</Table.Head>
                          <Table.Head className="whitespace-nowrap">Last active</Table.Head>
                        </Table.Row>
                      </Table.Header>
                      <Table.Body>
                        {report.people.map((person) => <PersonRow key={person.account} person={person} />)}
                      </Table.Body>
                    </Table>
                  </div>
                  {report.nextCursor !== undefined && (
                    <div className="mt-4 flex justify-center">
                      <Button ref={moreButton} variant="secondary" size="sm" loading={loadingMore} disabled={busy || loadingMore} onClick={() => void loadMore()}>
                        Load more people
                      </Button>
                    </div>
                  )}
                </section>
              </>
            )}
        </div>
      )}
    </section>
  )
}
