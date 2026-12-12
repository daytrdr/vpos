import { Button } from '@cloudflare/kumo'
import { ArrowUpRight, CalendarBlank, ListChecks, Planet, SunHorizon } from '@phosphor-icons/react'

const starters = [
  [SunHorizon, 'Plan my day', 'Help me plan today. Review the calendar and messages I’ve connected, flag conflicts, and suggest three priorities.'],
  [CalendarBlank, 'Prepare for a meeting', 'Help me prepare for my next meeting. Find relevant context in the tools I’ve connected, then draft an agenda and three questions.'],
  [ListChecks, 'Find loose ends', 'Review the sources I’ve connected for commitments I still owe. Group them by urgency and draft follow-ups for my review.'],
] as const

export const OrbitWelcome = ({ name, onPick, onPersonalize }: {
  name: string
  onPick: (text: string) => void
  onPersonalize: () => void
}) => (
  <div className="mx-auto my-4 w-full max-w-md space-y-5 px-1 sm:my-8">
    <div className="grid size-14 place-items-center rounded-2xl bg-kumo-brand/10 text-kumo-brand">
      <Planet size={34} weight="duotone" />
    </div>
    <div>
      <h2 className="break-words text-2xl font-semibold tracking-tight">Meet {name}</h2>
      <p className="mt-2 text-sm leading-6 text-kumo-subtle">
        Your personal assistant in Orbit. Talk here, hand off a task, or get a brief before your day starts.
      </p>
    </div>
    <div className="flex flex-col items-stretch gap-2">
      {starters.map(([Icon, label, prompt]) => (
        <Button key={label} variant="outline" className="!h-11 !w-full !justify-start !text-sm" onClick={() => onPick(prompt)}>
          <Icon size={18} className="text-kumo-subtle" /> {label}
          <ArrowUpRight className="ml-auto text-kumo-inactive" size={15} />
        </Button>
      ))}
    </div>
    <Button variant="ghost" size="sm" onClick={onPersonalize}>Change name or daily brief</Button>
  </div>
)
