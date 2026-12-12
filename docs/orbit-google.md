# Orbit and Google Calendar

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

## Live pilot checklist

Use a consented test calendar with non-sensitive invitations. Run these checks after deployment.

- [ ] Check a timed event in a second time zone. Confirm the local start, agenda, questions and
      event link in Tasks and in the next daily brief.
- [ ] Confirm no attachments appear by default. Opt in and check that only Google file links appear.
- [ ] Move the event and refresh. Then decline, cancel or mark it private and confirm it disappears.
- [ ] Disconnect Google, refresh and verify that the connection notice replaces meeting details
      while the rest of the brief stays readable. Confirm no invitation or email was sent.
