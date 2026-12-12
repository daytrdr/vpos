# Orbit, Google Calendar and Gmail drafts

Meeting prep adds a live card to the newest daily brief in your private Orbit conversation.
You can also preview the next meeting in Tasks without scheduling a brief.

## Set up a pilot

1. In [Google Cloud](https://console.cloud.google.com/apis/credentials), enable the Google Calendar API.
   Configure the OAuth audience for the pilot and add the test account if the app is in testing.
   Create a web application client. Register the exact Workshop origin followed by
   `/gatekeeper/google/oauth`, for example `https://ai.brandondement.net/gatekeeper/google/oauth`.
   Use a separate development client for local testing.
2. In the deployment project, add the `google` gatekeeper, run `pnpm cf-os check` and inspect
   the deployment plan. Deploy the Worker and its dependencies through the usual release process.
   Keep the existing login provider. Google connections do not require Google sign-in for Workshop.
3. Configure `CLIENT_ID` and `CLIENT_SECRET` on the Google Worker through
   `pnpm cf-os secrets google` in the deployment project. This publishes a Worker version.
   Check the deployment again. Keep credentials out of the repository, logs and chat.
4. In Workshop administration, enable **Meeting prep** for the pilot. Leave unrelated resources
   disabled. Neither the editable Calendar resource nor Gmail or Drive access is required.
5. In **Orbit → Tasks → Meeting prep**, choose **Connect and turn on**. Review the Google consent
   screen, select one calendar, and leave **Agenda only** selected unless you also want attachment
   links. Use **Preview meeting** to check the selection. For delivery in chat, enable the daily
   brief in Orbit settings and choose its local time and time zone.

## What the connection can read

Google grants read access at account level. The Workshop connection limits each read to the
selected calendar. In addition to the usual identity scopes (`openid`, `userinfo.email` and
`userinfo.profile`), the Meeting prep resource requests two [Calendar scopes](https://developers.google.com/workspace/calendar/api/auth).

| Google scope | Use |
| --- | --- |
| `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | Choose a calendar and show its name. |
| `https://www.googleapis.com/auth/calendar.events.readonly` | Look up the next eligible event. |

The card uses Google's [event listing](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)
to check the next 24 hours. It skips all-day, declined, cancelled, private, confidential and
unconfirmed events. It shows invitation text as plain text and labels suggested agenda items
when no agenda is available. If you opted in to attachments, the card can link to Google files.
It never opens them or requests their contents. Opening a link uses your own Google access.

The brief keeps a reference to the calendar connection. It does not copy event details into
chat history or the model prompt. The card checks Google on opening the brief, when you return
to the tab, at meeting start and at least every five minutes while visible. It expires after
24 hours. **Refresh meeting** checks immediately. An empty result leaves the brief unchanged.
If access fails, the card clears the previous result and identifies the affected connection.

**Turn off** stops the card. Changing the calendar or turning off meeting prep leaves existing
Workshop connections in place. Remove unused connections separately, or disconnect the Google
account to revoke its access across Workshop.

## Add Gmail draft access separately

1. Enable the Gmail API in the pilot project. Use the same web client and registered redirect.
   In Workshop administration, enable **Gmail drafts**. Leave the full **Gmail Mailbox**
   connection disabled for this pilot. Calendar consent alone cannot create a draft.
2. In Orbit, write meeting notes as your own message. For example, start with the meeting
   title, then put each decision on a line and list tasks under a `Next steps:` heading.
   Choose **Draft email** under the message. Orbit formats those notes locally. It leaves
   recipients blank, treats instructions in notes as ordinary text and flags action items
   whose owner or date is unclear. Check the wording and dates against **View original notes**.
3. Choose **Connect Gmail drafts** and review the Google consent screen. Google’s
   [compose scope](https://developers.google.com/workspace/gmail/api/auth/scopes)
   (`https://www.googleapis.com/auth/gmail.compose`) permits managing drafts and sending.
   The Workshop binding only exposes a plain-text draft and its status to the Orbit owner.
   It has no send, inbox, attachment, alias or invitation operation.
4. Enter the recipients, subject and message. **Discard preview** leaves Gmail untouched.
   **Review draft** stages the exact text in Workshop’s action history. **Reject and edit**
   returns to the editor. **Approve and save draft** writes to Gmail. Open the result in Gmail
   to continue. Orbit never sends it. Reopening the same source with the same connection
   checks the current message ID in Gmail so the link follows edits. If Gmail no longer
   has the draft, Orbit removes the link and does not recreate it.
5. If access expires, keep the preview open and reconnect the original Google account in
   Connections. If a save is uncertain, retry the same request. Orbit uses
   [draft search](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/list)
   and verifies the message identity and contents before reporting success. A missing or
   ambiguous match leaves the request unresolved. Check Gmail Drafts before withdrawing it.
   Withdrawal cannot remove an existing provider draft. Changing connections or copying the
   notes to a new message starts a separate follow-up.
6. **Tasks → Email follow-ups → Turn off** removes the selection once pending work is resolved.
   Disconnect the account separately to revoke its access across Workshop.

## Live pilot checklist

Use a consented test calendar with non-sensitive invitations. Run these checks after deployment.

- [ ] Check a timed event in a second time zone. Confirm the local start, agenda, questions and
      event link in Tasks and in the next daily brief.
- [ ] Confirm no attachments appear by default. Opt in and check that only Google file links appear.
- [ ] Move the event and refresh. Then decline, cancel or mark it private and confirm it disappears.
- [ ] Disconnect Google, refresh and verify that the connection notice replaces meeting details
      while the rest of the brief stays readable. Confirm no invitation or email was sent.
- [ ] With a separately consented test mailbox, edit and discard a preview. Confirm no draft appears.
      Reject a staged request, edit it, and approve one save. Confirm the link opens the intended
      draft in the right mailbox and that reopening the notes creates no duplicate. Do not send it.
