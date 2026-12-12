import { ArrowLeft, ArrowRight, Compass, Mountains, Waves } from '@phosphor-icons/react'
import { Landscape } from './Landscape'

const places = [
  { title: 'The long way west', subtitle: 'Two quiet weekends on the Pacific coast', body: 'Choose a field guide below to explore the route.' },
  { title: 'Cape Lookout', subtitle: 'Oregon · 2 nights', body: 'Follow the headland through spruce forest, stop for lunch in Tillamook and watch the sun set from the beach.' },
  { title: 'Lake Crescent', subtitle: 'Washington · 3 nights', body: 'Walk beneath the old-growth canopy in the morning. Paddle the lake in the afternoon and stay by the shore.' },
]

export const DemoBrowser = ({ page, onPage }: { page: number; onPage: (page: number) => void }) => (
  <div className="flex h-full flex-col text-xs">
    <div className="flex items-center gap-2 border-b border-kumo-line px-3 py-2">
      <button aria-label="Previous guide" disabled={!page} className="disabled:opacity-30" onClick={() => onPage(page - 1)}><ArrowLeft size={15} /></button>
      <button aria-label="Next guide" disabled={page === 2} className="disabled:opacity-30" onClick={() => onPage(page + 1)}><ArrowRight size={15} /></button>
      <div className="flex min-w-0 flex-1 items-center justify-center gap-2 rounded-md bg-kumo-tint px-2 py-1.5 text-kumo-subtle">
        <Compass size={14} /><span className="truncate">fieldnotes.demo / {['west', 'cape-lookout', 'lake-crescent'][page]}</span>
      </div>
    </div>
    <div className="relative min-h-28 flex-1 overflow-hidden">
      <Landscape dusk={page !== 2} />
      <span className="absolute left-4 top-4 rounded-full bg-kumo-base/90 px-3 py-1.5 font-medium tracking-wide">Fieldnotes / 0{page + 1}</span>
    </div>
    <div className="space-y-2 px-5 py-4">
      <h3 className="font-serif text-2xl leading-tight tracking-tight">{places[page].title}</h3>
      <p className="font-medium">{places[page].subtitle}</p>
      <p className="leading-5 text-kumo-subtle">{places[page].body}</p>
      <div className="flex flex-wrap gap-2 pt-1">
        {([[Waves, 1], [Mountains, 2]] as const).map(([Icon, index]) => (
          <button key={index} aria-pressed={page === index} onClick={() => onPage(index)}
            className="flex items-center gap-2 rounded-lg border border-kumo-line px-2 py-2 hover:bg-kumo-tint aria-pressed:bg-kumo-info-tint">
            <Icon size={15} />{places[index].title}
          </button>
        ))}
      </div>
    </div>
  </div>
)
