import { useEffect, useId, useState, type ComponentProps } from 'react'
import { Button, Collapsible, Empty, Loader, Select, Table } from '@cloudflare/kumo'
import { ArrowsClockwise, ChartBar } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import { ADMIN_ACTIVITY_KINDS, ADMIN_LIST_MAX_LIMIT } from '@gadgets/workshop-shared/api'
import type { AdminActivityPerson, AdminActivityReport, AdminApi, AdminFormat } from '@gadgets/workshop-shared/api'
import { isUnknownMethodError, logRpcFailure } from '../../rpcErrors'
import { ActivityTrendChart, dayName } from './ActivityTrendChart'
import {
  ACTIVITY_KIND_LABELS, ACTIVITY_RANGES, MAIN_SERIES, isEmptyReport, outputLabel, seriesByDay,
  seriesLabel, seriesOnDay, seriesTotal, type ActivityRange, type ActivitySeries,
} from './activityReport'

const CARD = 'bg-kumo-elevated border border-kumo-line rounded-xl p-6'
const TILE = 'bg-kumo-elevated border border-kumo-line rounded-xl p-4'
const NUMBER = new Intl.NumberFormat('en')
const PERCENT = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 0 })

// The first cell of a body row, naming the row for whoever reads a column down. A plain <th>, as
// Kumo's Table.Head does not take `scope`; and since Kumo's Table styles every <th> as a column
// header (bold, with the base background and a rule), it is given back the look of the cells
// beside it.
const RowHeader = ({ className = '', ...props }: Omit<ComponentProps<'th'>, 'scope'>) => (
  <th {...props} scope="row" className={`border-b-0! bg-transparent! text-left font-normal! ${className}`} />
)

// The kinds the people table gives a column each.
const TABLE_KINDS = ['signIn', 'workspaceCreated', 'chatStarted', 'messageSent', 'gadgetCreated'] as const

// The answer to one load of the report, for the load it answered (see `load` below) and the
// capability it was asked of: a new `admin` is a different server's answer to come, so what the
// old one said is not current. (The stub is a field of the answer, never the state itself.)
// `unsupported` is a server that predates the report, which a retry cannot cure.
type Answer = { load: number; admin: RpcStub<AdminApi> } & (
  { report: AdminActivityReport } | { failed: 'error' | 'unsupported' })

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
                  {MAIN_SERIES.map((option) => (
                    <Table.Head key={option} className="text-right">{seriesLabel(option)}</Table.Head>
                  ))}
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {report.byDay.toReversed().map((entry) => (
                  <Table.Row key={entry.day}>
                    <RowHeader className="whitespace-nowrap"><time dateTime={entry.day}>{dayName(entry.day)}</time></RowHeader>
                    {MAIN_SERIES.map((option) => (
                      <Table.Cell key={option} className="text-right tabular-nums">{NUMBER.format(seriesOnDay(entry, option))}</Table.Cell>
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
                  <RowHeader className="break-words">{outputLabel(output, formats)}</RowHeader>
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
                  <RowHeader className="text-kumo-subtle">Other formats</RowHeader>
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
              <RowHeader>{ACTIVITY_KIND_LABELS[kind]}</RowHeader>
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
    <RowHeader className="min-w-48">
      {person.user
        ? (
          <>
            <span className="block break-words text-sm text-kumo-default">{person.user.name || person.user.id}</span>
            <span className="block break-all font-mono text-xs text-kumo-subtle">{person.user.id}</span>
          </>
        )
        : (
          <>
            {/* No name, as the directory has not learned whose account it is yet, or as the
                person's id is too long to list (see AdminActivityPerson.user). */}
            <span className="block text-sm text-kumo-default">Unnamed account</span>
            <span className="block break-all font-mono text-xs text-kumo-subtle" title="The account’s internal id">
              {person.account}
            </span>
          </>
        )}
    </RowHeader>
    {TABLE_KINDS.map((kind) => (
      <Table.Cell key={kind} className="text-right tabular-nums">{NUMBER.format(person.counts[kind])}</Table.Cell>
    ))}
    <Table.Cell className="text-right font-semibold tabular-nums">{NUMBER.format(person.total)}</Table.Cell>
    <Table.Cell className="whitespace-nowrap text-sm text-kumo-subtle">
      <time dateTime={person.lastActiveDay}>{dayName(person.lastActiveDay)}</time>
    </Table.Cell>
  </Table.Row>
)

/**
 * The admin Activity tab: what people did on the deployment over the last 7, 30 or 90 UTC days, as
 * counted since the deployment began keeping the activity report: summary figures, a daily trend,
 * what was created by output format, every kind of activity, and the most active people.
 */
export const AdminActivityPanel = ({ admin, formats }: AdminActivityPanelProps) => {
  const heading = useId()
  const peopleHeading = useId()
  // Every load has a number of its own, a change of range and a Refresh alike, so that the answer
  // to an earlier one is told apart even when it asked for the same days.
  const [{ days, load }, setRange] = useState<{ days: ActivityRange; load: number }>({ days: 30, load: 0 })
  const [answer, setAnswer] = useState<Answer | null>(null)

  useEffect(() => {
    let current = true
    // The most people the report lists, in one request: it has no next page.
    admin.getActivityReport({ days, limit: ADMIN_LIST_MAX_LIMIT }).then(
      (report) => { if (current) setAnswer({ load, admin, report }) },
      (err: unknown) => {
        if (!current) return
        const unsupported = isUnknownMethodError(err, 'getActivityReport')
        if (!unsupported) logRpcFailure('Failed to load the activity report:', err)
        setAnswer({ load, admin, failed: unsupported ? 'unsupported' : 'error' })
      },
    )
    return () => { current = false }
  }, [admin, days, load])

  // A report shown stays, dimmed, until the load that replaces it answers, from the same `admin`.
  const report = answer !== null && 'report' in answer ? answer.report : null
  const busy = answer?.load !== load || answer.admin !== admin
  const failed = answer !== null && 'failed' in answer && !busy ? answer.failed : null
  const reload = () => setRange((shown) => ({ ...shown, load: shown.load + 1 }))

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
              onValueChange={(value) => { if (value !== null) setRange((shown) => ({ days: value, load: shown.load + 1 })) }}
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
            disabled={busy || failed === 'unsupported'}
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
      {failed === 'error' && (
        <div className={`${CARD} text-center`}>
          <p role="alert" className="text-sm text-kumo-danger">Couldn’t load the activity report.</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={reload}>Retry</Button>
        </div>
      )}
      {failed === 'unsupported' && (
        <div className={CARD}>
          <Empty
            icon={<ChartBar size={32} />}
            title="This server doesn’t have the activity report yet"
            description="The server is running an earlier version than this page. The report appears here once the server is updated."
          />
        </div>
      )}
      {report !== null && failed === null && (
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
                    {report.people.length < report.activeUsers
                      ? `Showing the ${NUMBER.format(report.people.length)} most active of ${NUMBER.format(report.activeUsers)} people active in the last ${report.days} days.`
                      : `${NUMBER.format(report.activeUsers)} ${report.activeUsers === 1 ? 'person' : 'people'} active in the last ${report.days} days, most active first.`}
                  </p>
                  <div className="overflow-x-auto">
                    <Table>
                      <Table.Header>
                        <Table.Row>
                          <Table.Head>Person</Table.Head>
                          {TABLE_KINDS.map((kind) => (
                            <Table.Head key={kind} className="text-right">{ACTIVITY_KIND_LABELS[kind]}</Table.Head>
                          ))}
                          <Table.Head className="text-right">All activity</Table.Head>
                          <Table.Head className="whitespace-nowrap">Last active (UTC)</Table.Head>
                        </Table.Row>
                      </Table.Header>
                      <Table.Body>
                        {report.people.map((person) => <PersonRow key={person.account} person={person} />)}
                      </Table.Body>
                    </Table>
                  </div>
                  {report.people.some((person) => person.user === undefined) && (
                    <p className="mt-4 text-sm text-kumo-subtle">
                      An unnamed account is listed by its internal id: the directory hasn’t yet
                      learned whose it is, or its user id is too long to list here.
                    </p>
                  )}
                </section>
              </>
            )}
        </div>
      )}
    </section>
  )
}
