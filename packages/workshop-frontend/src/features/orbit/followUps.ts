import type { AiChatMessage, OrbitFollowUp, OrbitFollowUpChange, OrbitSource } from '@gadgets/workshop-shared/api'
import { orbitInstant, orbitLocalTime } from '@gadgets/workshop-shared/orbit-time'

export type FollowUpDraft = Extract<OrbitFollowUpChange, { action: 'save' }>
export type Suggestion = { answer: string; draft: FollowUpDraft }

export const sameSource = (a: OrbitSource, b: OrbitSource) => a.chatId === b.chatId && a.sequence === b.sequence
export const isOpen = (item: OrbitFollowUp) => item.status === 'pending' || item.status === 'reminded'
export const whenDue = ({ dueAt, timeZone }: Pick<FollowUpDraft, 'dueAt' | 'timeZone'>) =>
  new Date(dueAt).toLocaleString(undefined, { timeZone, dateStyle: 'medium', timeStyle: 'short' }) + ' · ' + timeZone

export const exactMinute = (local: string, zone: string) => {
  const at = orbitInstant(local, zone)
  if (orbitLocalTime(at, zone) !== local) throw new Error('That time is skipped by the clock change. Pick another time.')
  return at
}

/** Keep the original zone when preferences change. Suggestions are inert until the owner confirms. */
export const suggestionsFor = (messages: readonly AiChatMessage[], owner: string) => {
  const suggestions = new Map<number, Suggestion>()
  let source: OrbitSource | undefined
  for (const row of messages) {
    if (row.type === 'agentNudge' || row.type === 'agentCallback' || row.type === 'slashCommand') source = undefined
    if (row.type !== 'message') continue
    if (row.author.type === 'user') {
      source = row.author.id === owner && row.generatedBySlashCommandSequence === undefined && row.message.trim()
        ? { chatId: row.chatId, sequence: row.sequence } : undefined
      continue
    }
    if (!source || row.author.type !== 'agent' || row.toolCalls?.length || !row.message.trim()) continue
    const match = /(?:^|\n)Follow-up suggestion: ([^|\r\n]{1,160}) \| (\d{4}-\d\d-\d\d) (\d\d:\d\d) ([\w/+.-]{1,80})$/.exec(row.message.trimEnd())
    if (match && match[1].trim() && row.chatId === source.chatId) {
      const [, title, day, time, timeZone] = match
      try {
        const dueAt = exactMinute(day + 'T' + time, timeZone)
        if (dueAt > row.timestamp.getTime()) suggestions.set(row.sequence, {
          answer: row.message.slice(0, match.index).trimEnd(),
          draft: { action: 'save', title: title.trim(), source, dueAt, timeZone },
        })
      } catch {
        // Unknown zones and invalid calendar times stay ordinary prose.
      }
    }
    source = undefined
  }
  return suggestions
}
