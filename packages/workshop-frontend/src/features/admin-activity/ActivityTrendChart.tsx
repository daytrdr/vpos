const NUMBER = new Intl.NumberFormat('en')

const DAY = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' })

/** A UTC day (YYYY-MM-DD), named as a date. The report counts UTC days, so it is read in UTC. */
export const dayName = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isNaN(date.getTime()) ? day : DAY.format(date)
}

/** The value axis' top: twice a round whole number (1, 2, 3, 4, 5, 6 or 8 times a power of ten)
 * at least half the peak, so that its midpoint is labelled with a whole number too. */
export const axisTop = (peak: number): number => {
  const half = Math.max(1, Math.ceil(peak / 2))
  const magnitude = 10 ** Math.floor(Math.log10(half))
  const round = [1, 2, 3, 4, 5, 6, 8, 10].map((m) => m * magnitude).find((n) => n >= half)!
  return round * 2
}

type ActivityTrendChartProps = {
  /** What the bars count, for the chart's description. */
  label: string
  /** One entry per UTC day, oldest first. */
  days: { day: string; value: number }[]
}

/**
 * Bars of one figure per UTC day, with a value axis and the window's first, middle and last days
 * named. The drawing is hidden from assistive technology, which is given its peak in words
 * instead; the tab lists every day's figures in a table.
 */
export const ActivityTrendChart = ({ label, days }: ActivityTrendChartProps) => {
  const peak = days.reduce((best, entry) => entry.value > best.value ? entry : best, days[0] ?? { day: '', value: 0 })
  const top = axisTop(peak.value)
  const labelled = new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])
  const summary = peak.value === 0
    ? `${label}: none on any day.`
    : `${label} per UTC day, from ${dayName(days[0]!.day)} to ${dayName(days[days.length - 1]!.day)}. ` +
      `The most was ${NUMBER.format(peak.value)}, on ${dayName(peak.day)}.`

  return (
    <figure className="m-0">
      <figcaption className="sr-only">{summary}</figcaption>
      <div aria-hidden="true">
        <div className="flex gap-2">
          <div className="flex h-40 w-10 shrink-0 flex-col justify-between text-right text-xs tabular-nums text-kumo-subtle">
            <span className="-translate-y-1/2">{NUMBER.format(top)}</span>
            <span>{NUMBER.format(top / 2)}</span>
            <span className="translate-y-1/2">0</span>
          </div>
          <div className="relative h-40 min-w-0 flex-1 border-b border-l border-kumo-line">
            <div className="absolute inset-x-0 top-0 border-t border-dashed border-kumo-line" />
            <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-kumo-line" />
            <div className={`relative flex h-full items-end ${days.length > 31 ? 'gap-px' : 'gap-1'} px-px`}>
              {days.map(({ day, value }) => (
                <div
                  key={day}
                  className="min-w-0 flex-1 rounded-t-sm bg-kumo-brand"
                  style={{ height: `${(value / top) * 100}%` }}
                  title={`${dayName(day)}: ${NUMBER.format(value)}`}
                />
              ))}
            </div>
          </div>
        </div>
        <div className="relative ml-12 mt-1 h-4 text-xs text-kumo-subtle">
          {days.map(({ day }, index) => labelled.has(index) && (
            <span
              key={day}
              className="absolute whitespace-nowrap"
              style={days.length === 1
                ? { left: '50%', transform: 'translateX(-50%)' }
                : index === 0
                  ? { left: 0 }
                  : index === days.length - 1
                    ? { right: 0 }
                    : { left: `${((index + 0.5) / days.length) * 100}%`, transform: 'translateX(-50%)' }}
            >
              {dayName(day)}
            </span>
          ))}
        </div>
      </div>
    </figure>
  )
}
