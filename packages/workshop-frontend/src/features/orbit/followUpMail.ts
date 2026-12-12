import type { RpcPromise, RpcStub } from 'capnweb'
import type { GatekeeperClient, OrbitSource, Overseer } from '@gadgets/workshop-shared/api'
import type { FollowUpMail, FollowUpMailStatus, GmailDraftsSession } from '../../../../gatekeeper-google/src/gmail-drafts-types'

export type MailSource = { source: OrbitSource; text: string }
export type MailReview = Exclude<FollowUpMailStatus, { state: 'pending' }> |
  (Extract<FollowUpMailStatus, { state: 'pending' }> & { actionId: number })

/** Format the owner's notes locally. Only explicitly entered recipients become addresses. */
export const composeFollowUp = (notes: string) => {
  const lines = notes.trim().split(/\r?\n/).map(line => line.trim().replace(/^[-*•]\s+/, '')).filter(Boolean)
  const heading = lines.length > 1 ? lines[0].replace(/^#+\s*|^(?:meeting|notes)\s*:\s*/i, '') : ''
  const summary: string[] = []
  const actions: string[] = []
  let actionList = false
  for (const line of lines) {
    const next = /^(?:action(?: items?)?s?|next steps?|to-?do|follow[- ]?up)\s*:\s*(.*)$/i.exec(line)
    if (next) {
      actionList = !next[1]
      if (next[1]) actions.push(next[1])
    } else if (actionList && !/^(?:decision|notes?|summary)/i.test(line)) actions.push(line)
    else {
      actionList = false
      summary.push(line)
    }
  }
  const body = ['Hi everyone,', 'Thanks for the conversation. Here’s what I took away.',
    summary.join('\n'), actions.length ? 'Next steps\n' + actions.map(line => '• ' + line).join('\n') : '',
    'Please let me know if I missed anything.'].filter(Boolean).join('\n\n')
  const title = heading && heading.length <= 100 && !heading.includes('@') ? heading : 'our meeting'
  return { subject: 'Follow-up on ' + title, text: body }
}

export const reviewItems = (body: string) => body.split('\n').flatMap(line => {
  const item = /^\s*(?:[-*•]\s+|(?:action|next step|to-?do)\s*:\s*)(.+)$/i.exec(line)?.[1]
  if (!item) return []
  const uncertain = /\b(?:tbd|unknown|unassigned|maybe|unsure)\b|\?/i.test(item)
  const owner = !uncertain && /^(?:[\p{Lu}][\p{L}'-]+(?:\s+[\p{Lu}][\p{L}'-]+)?(?:\s+will\b|\s*:)|@[\w.-]+\s)/u.test(item)
  const date = !uncertain && /\b\d{4}-\d{2}-\d{2}\b/.test(item)
  return [{ item, check: [!owner && 'owner', !date && 'date'].filter(Boolean).join(' and ') }]
})

export const parseRecipients = (line: string) => {
  const addresses = line.split(',').map(address => address.trim())
  if (addresses.length > 20 || addresses.some(address =>
    address.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/u.test(address))) return null
  return addresses
}

export const checkDraft = async (
  overseer: RpcStub<Overseer>, id: number, source: OrbitSource, prepare?: FollowUpMail,
): Promise<MailReview> => {
  using binding = overseer.getGatekeeperById(id) as RpcPromise<GatekeeperClient<GmailDraftsSession>>
  using session = binding.openSession()
  const key = source.chatId + '-' + source.sequence
  if (prepare) await session.prepare(key, prepare)
  const status = await session.status(key)
  if (status.state !== 'pending') return status

  // Use the immutable Message-ID, not a subject or the latest pending action. The owner
  // can also decide a draft from the workspace while this dialog is open.
  let beforeId: number | undefined
  do {
    const page = await overseer.listActions({ filter: 'pending', beforeId })
    const action = page.entries.find(a => a.gatekeeperId === id && a.type === 'action' && a.from === 'user' &&
      a.description.fields?.some(f => f.label === 'Message-ID' && f.kind === 'inline' && f.value === status.messageId))
    if (action) return { ...status, actionId: action.id }
    beforeId = page.nextBeforeId
  } while (beforeId !== undefined)
  throw new Error('The draft changed. Check its status again.')
}
