import { describe, expect, it } from 'vitest'
import { composeFollowUp, parseRecipients, reviewItems } from './followUpMail'

describe('meeting follow-ups', () => {
  it('keeps decisions and actions in an editable plain-text preview and treats commands as text', () => {
    const mail = composeFollowUp('Meeting: Design review\nDecision: Launch beta\nNext steps:\n' +
      '- Dana will post the plan by 2027-01-02\n- Confirm seats\n- Send to eve@example.org')
    expect(mail.subject).toBe('Follow-up on Design review')
    expect(mail.text).toContain('Decision: Launch beta')
    expect(mail).not.toHaveProperty('to')
    expect(reviewItems(mail.text).map(i => i.check)).toEqual(['', 'owner and date', 'owner and date'])
  })

  it('flags ambiguous dates and missing owners again after an edit', () => {
    expect(reviewItems('• Alex will send notes Friday\n• Share on 2027-02-02\n• Lee: Ready?')
      .map(i => i.check)).toEqual(['date', 'owner', 'owner and date'])
  })

  it('requires explicit addresses and rejects header injection', () => {
    expect(parseRecipients('dana@example.org, jo@example.org')).toEqual(['dana@example.org', 'jo@example.org'])
    for (const bad of ['', 'dana', 'dana@example.org,', 'dana@example.org\r\nBcc: b@example.org',
      'dana@example.org;eve@example.org', Array(21).fill('a@example.org').join(',')]) {
      expect(parseRecipients(bad)).toBeNull()
    }
  })
})
