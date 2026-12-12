import { useId } from 'react'

/** The desktop and the local guide share the same illustrated coast at different times of day. */
export const Landscape = ({ dusk = false }: { dusk?: boolean }) => {
  const id = useId()
  const sky = dusk ? 'var(--color-kumo-brand)' : 'var(--color-kumo-info)'
  const ink = 'var(--color-kumo-contrast)'
  const light = 'var(--color-kumo-base)'
  return (
    <svg aria-hidden="true" className="absolute inset-0 size-full" viewBox="0 0 900 780" preserveAspectRatio="xMidYMid slice">
      <defs>
        <linearGradient id={id + 'sky'} x2="0" y2="1">
          <stop stopColor={sky} /><stop offset=".43" stopColor={light} /><stop offset=".59" stopColor="var(--color-kumo-warning)" />
          <stop offset=".84" stopColor={sky} /><stop offset="1" stopColor={ink} />
        </linearGradient>
        <radialGradient id={id + 'sun'}>
          <stop offset=".13" stopColor={light} /><stop offset=".14" stopColor={light} stopOpacity=".65" />
          <stop offset=".96" stopColor={light} stopOpacity="0" />
        </radialGradient>
        <path id={id + 'pine'} d="M0 0l-4-46-19 6 14-25-9 2 13-27-7 3 12-38 12 38-7-3 13 27-9-2 14 25-19-6z" />
      </defs>
      <path fill={`url(#${id}sky)`} d="M0 0h900v780H0z" />
      <circle cx="585" cy="315" r="305" fill={`url(#${id}sun)`} />
      <g fill="none" stroke={light} strokeLinecap="round" opacity=".55">
        <path strokeWidth="3" d="M80 268h269m-45 7h84m164 19h167m-67-7h150" />
        {Array.from({ length: 76 }, (_, i) => <path key={i} strokeWidth={1 + i % 3}
          d={`M${(i * 193) % 900} ${435 + (i * 47) % 315}h${30 + (i * 13) % 108}`} />)}
      </g>
      <g fill={ink}>
        <path opacity=".2" d="M0 420V270l159 66 111-36 78 50 26-10 118 55 83-25 42 8 126-81 55 18 102-29v134Z" />
        <path opacity=".38" d="M900 449H450l74-16 45-2 79-28 36-5 74-31 50-6 92-54ZM0 455h401l-39-21-99-13-87-36-111-23L0 326Z" />
        <path opacity=".64" d="M0 520h510l-117-25-117-16-67-29L0 402Zm900-142-116 72-70 24-68 23-50 10h304Z" />
        <path opacity=".82" d="M0 550q80-15 180 22t242 75l120 42H0Zm900-66-135 56-68 41-90 22 293 12Z" />
        {Array.from({ length: 98 }, (_, i) => {
          const x = i * 9.4
          const y = 598 + 143 * Math.sin(x / 265)
          return <use key={i} href={'#' + id + 'pine'} transform={`translate(${x} ${y}) scale(${.23 + i * 17 % 23 / 30})`} />
        })}
        <path d="M0 570q85 18 184 67 169 79 302 62 240-27 414-179v260H0z" />
      </g>
    </svg>
  )
}
