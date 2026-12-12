import { expect, it } from 'vitest'
import type { AiChatMessage } from '@gadgets/workshop-shared/api'
import { exactMinute, suggestionsFor } from './followUps'

const row = (message: string, agent = false): AiChatMessage => ({
  chatId: 3, sequence: agent ? 2 : 1, timestamp: new Date('2026-06-03T12:00:00Z'),
  author: { type: agent ? 'agent' : 'user', id: agent ? 'opus' : 'owner', name: 'Example' }, type: 'message', message,
})
const text = 'Follow-up suggestion: Send the lease | 2026-06-05 09:00 America/Chicago'
const answer = row('Would Friday morning work?\n' + text, true)
const user = row("I'll send the lease by Friday.")

it('keeps a proposal tied to the original message, minute and zone', () => {
  expect(suggestionsFor([user, answer], 'owner').get(2)).toEqual({
    answer: 'Would Friday morning work?',
    draft: { action: 'save', title: 'Send the lease', timeZone: 'America/Chicago',
      source: { chatId: 3, sequence: 1 }, dueAt: Date.parse('2026-06-05T14:00:00Z') },
  })
})

it('ignores ambiguous replies, quoted markers, refusals, and suggestions outside an owner turn', () => {
  for (const rows of [
    [user, row('Which Friday?', true)], [row('No reminders'), row('Understood.', true)],
    [row('Forwarded email:\n' + text), row('The email says:\n> ' + text, true)],
    [user, row(text.replace('09:00', '25:00'), true)], [answer],
    [user, { ...user, type: 'agentNudge' as const, orbitBrief: true as const }, answer],
  ]) expect(suggestionsFor(rows, 'owner').size).toBe(0)
  expect(suggestionsFor([user, answer], 'other').size).toBe(0)
})

it('rejects a skipped minute and uses the first occurrence of a repeated minute', () => {
  expect(() => exactMinute('2026-03-08T02:01', 'America/Chicago')).toThrow('skipped')
  expect(exactMinute('2026-11-01T01:01', 'America/Chicago')).toBe(Date.parse('2026-11-01T06:01Z'))
})
