import { Button, Input } from '@cloudflare/kumo'
import { Binoculars, Plus, X } from '@phosphor-icons/react'
import { Link } from '@tanstack/react-router'

export const OrbitWatchEditor = ({ topics, onChange }: {
  topics: string[]
  onChange: (topics: string[]) => void
}) => (
  <fieldset className="min-w-0 space-y-3 border-t border-kumo-line pt-3 text-xs">
    <legend className="sr-only">Watchlist</legend>
    <div className="flex items-center gap-2 font-medium">
      <Binoculars size={17} /> Public watchlist
      <span className="ml-auto tabular-nums text-kumo-subtle">{topics.length} / 3</span>
    </div>
    <p className="leading-5 text-kumo-subtle">
      Each brief sends just the words below to <Link to="/gatekeepers" className="text-kumo-link underline">Web Search</Link>.
      {' '}One paid search per topic, billed separately. Leave out private details.
    </p>
    {topics.map((topic, i) => (
      <div key={i}>
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <Input aria-label={`Public topic ${i + 1}`} maxLength={160} required value={topic}
              placeholder="Cape Lookout trail closures"
              onChange={e => onChange(topics.map((t, index) => index === i ? e.target.value : t))} />
          </div>
          <Button type="button" variant="ghost" shape="square" aria-label={`Remove topic ${i + 1}`} icon={X}
            onClick={() => onChange(topics.filter((_, index) => index !== i))} />
        </div>
        {topic.trim() && <p className="mt-1 break-words text-kumo-subtle">Search for “<bdi className="whitespace-pre-wrap">{topic.trim()}</bdi>”</p>}
      </div>
    ))}
    {topics.length < 3 && <Button type="button" size="sm" icon={Plus} onClick={() => onChange([...topics, ''])}>
      Add public topic
    </Button>}
  </fieldset>
)
