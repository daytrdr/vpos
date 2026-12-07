import type { AdminActivityKind, AdminActivityReport, AdminFormat } from '@gadgets/workshop-shared/api'

/** The windows the Activity tab offers, in UTC days. */
export const ACTIVITY_RANGES = [7, 30, 90] as const

/** One of ACTIVITY_RANGES. */
export type ActivityRange = (typeof ACTIVITY_RANGES)[number]

/** What each kind of activity is called, as a count of it. */
export const ACTIVITY_KIND_LABELS: Record<AdminActivityKind, string> = {
  accountCreated: 'New accounts',
  signIn: 'Sign-ins',
  session: 'Visits',
  workspaceCreated: 'Workspaces created',
  workspaceOpened: 'Workspaces opened',
  workspaceDeleted: 'Workspaces deleted',
  chatStarted: 'Chats started',
  messageSent: 'Messages sent',
  changesMerged: 'Changes accepted',
  gadgetUiOpened: 'Gadget UIs opened',
  gadgetCreated: 'Gadgets created',
  connectionCreated: 'Connections added',
  connectionRemoved: 'Connections removed',
  blueprintPublished: 'Blueprints published',
  blueprintImported: 'Blueprints imported',
}

/** A figure the tab can show over the window and draw per day: active people, or one kind. */
export type ActivitySeries = 'activeUsers' | AdminActivityKind

/** The series the summary shows, the trend chart offers and the daily figures list, in order. */
export const MAIN_SERIES: readonly ActivitySeries[] = [
  'activeUsers', 'accountCreated', 'workspaceCreated', 'chatStarted', 'messageSent', 'gadgetCreated',
]

/** What a series is called. */
export const seriesLabel = (series: ActivitySeries): string =>
  series === 'activeUsers' ? 'Active people' : ACTIVITY_KIND_LABELS[series]

/** A series' figure over the whole window: for active people, each person once. */
export const seriesTotal = (report: AdminActivityReport, series: ActivitySeries): number =>
  series === 'activeUsers' ? report.activeUsers : report.totals[series]

/** A series' figure on one day of the window. */
export const seriesOnDay = (day: AdminActivityReport['byDay'][number], series: ActivitySeries): number =>
  series === 'activeUsers' ? day.activeUsers : day.counts[series]

/** A series' figure for each day of the window, oldest first. */
export const seriesByDay = (report: AdminActivityReport, series: ActivitySeries): number[] =>
  report.byDay.map((day) => seriesOnDay(day, series))

/** Whether anyone did anything counted in the report's window. */
export const isEmptyReport = (report: AdminActivityReport): boolean => report.activeUsers === 0

/**
 * The name of a gadget's output format, as the deployment names its formats: the plural the
 * deployment gives a promoted format with that id (with its overrides), "Apps" for a gadget that
 * declares none, and else the id itself, which a blueprint the deployment does not offer declared.
 */
export const outputLabel = (output: string | null, formats: readonly AdminFormat[]): string => {
  if (output === null) return 'Apps'
  return formats.find((format) => format.output?.id === output)?.output?.plural ?? output
}
