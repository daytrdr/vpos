import { Button } from '@cloudflare/kumo'
import { BookmarkSimple, ChatCircleText, LockSimple, PencilSimple } from '@phosphor-icons/react'
import { ORBIT_MEMORY_LIMIT } from '@gadgets/workshop-shared/api'
import { useOrbitActions } from './orbitActionContext'

export const OrbitMemories = () => {
  const { state, view, openMemory } = useOrbitActions()
  const memories = state.memories ?? []
  return (
    <section aria-labelledby="orbit-memory-title" className="mx-auto max-w-2xl space-y-5 p-5 text-sm">
      <div>
        <div className="flex items-center justify-between gap-3">
          <h2 id="orbit-memory-title" className="min-w-0 break-words text-lg font-semibold tracking-tight">
            What <bdi>{state.settings.name}</bdi> knows
          </h2>
          <span className="shrink-0 text-xs tabular-nums text-kumo-subtle">{memories.length} / {ORBIT_MEMORY_LIMIT} saved</span>
        </div>
        <p className="mt-1 text-kumo-subtle">Choose <strong>Remember this</strong> on one of your messages to save a fact.</p>
      </div>
      {memories.length >= ORBIT_MEMORY_LIMIT && (
        <p role="status" className="rounded-xl bg-kumo-warning-tint p-3">Memory is full. Forget one fact to save another.</p>
      )}
      {!memories.length ? (
        <div className="rounded-2xl border border-dashed border-kumo-line p-7 text-center">
          <BookmarkSimple className="mx-auto text-kumo-brand" weight="duotone" size={32} />
          <h3 className="mt-3 font-medium">No saved memories yet</h3>
          <p className="mx-auto mt-1 max-w-xs text-kumo-subtle">Try a preference like “I prefer weekend trips within a two-hour drive.”</p>
        </div>
      ) : (
        <ul className="divide-y divide-kumo-line rounded-2xl border border-kumo-line bg-kumo-elevated px-4">
          {memories.map(({ revision, source, fact }) => (
            <li key={revision} className="space-y-3 py-4">
              <p className="whitespace-pre-wrap break-words leading-relaxed" dir="auto">{fact}</p>
              <div className="flex flex-wrap items-center gap-1">
                <Button size="xs" variant="ghost" icon={ChatCircleText} onClick={() => view(source)}>Source message</Button>
                <div className="ml-auto flex gap-1">
                  <Button size="xs" icon={PencilSimple} onClick={() => openMemory({ action: 'edit', revision, fact })}>Edit</Button>
                  <Button size="xs" variant="ghost" onClick={() => openMemory({ action: 'forget', revision, fact })}>Forget</Button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="flex gap-2 text-xs leading-relaxed text-kumo-subtle">
        <LockSimple size={16} className="shrink-0" />
        Only your private Orbit chats and daily briefs use these facts. Deleting a conversation keeps its saved memories.
      </p>
    </section>
  )
}
