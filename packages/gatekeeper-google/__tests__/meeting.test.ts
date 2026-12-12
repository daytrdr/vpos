import {afterEach, describe, expect, it, vi} from "vitest";
import {GoogleCalendarApi} from "../src/calendar-api";
import {upcomingMeeting} from "../src/meeting";
import {
  GOOGLE_MEETING_RESOURCE, GOOGLE_CALENDAR_RESOURCE, IDENTITY_SCOPES,
  parseResourceUrl, resourcesCoveredByScopes, resourceUrlPatternsToOAuthScopes,
} from "../src/resources";

const now = Date.parse("2026-12-10T14:00:00Z");
const invite = {summary: "Pilot handoff", status: "confirmed", start: {dateTime: "2026-12-10T10:30:00-05:00"},
  end: {dateTime: "2026-12-10T11:00:00-05:00"}, htmlLink: "https://www.google.com/calendar/event?eid=handoff",
  description: "<p>Agenda</p>Review pilot<br>Who signs off?", attendees: [{self: true, responseStatus: "accepted"}],
  attachments: [{title: "Summary", fileUrl: "https://docs.google.com/document/d/file-id/edit"},
    {title: "Untrusted URL", fileUrl: "https://example.com/file/d/secret"}]};

afterEach(() => vi.unstubAllGlobals());

describe("Google Calendar meeting preview", () => {
  it("uses independent read-only consent and refuses relative or ambiguous identifiers", () => {
    const pattern = GOOGLE_MEETING_RESOURCE.urlPattern;
    const scopes = resourceUrlPatternsToOAuthScopes([pattern]);
    expect(scopes).toEqual([...IDENTITY_SCOPES, "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events.readonly"]);
    expect(resourcesCoveredByScopes([pattern, GOOGLE_CALENDAR_RESOURCE.urlPattern], scopes)).toEqual([pattern]);
    expect(parseResourceUrl("https://calendar.google.com/agenda/team%40example.org/"))
        .toEqual({kind: "meeting", calendarId: "team@example.org", materials: false});
    for (const bad of ["primary", "PRIMARY", "%20", "a%2Fb", "a/b", ""]) {
      expect(() => parseResourceUrl("https://calendar.google.com/agenda/" + bad + "/")).toThrow();
    }
  });

  it("minimizes event data and shows only opted-in Google attachment links", () => {
    const meeting = upcomingMeeting(invite, now, false);
    expect(meeting).toEqual({title: invite.summary, start: new Date("2026-12-10T15:30Z"), end: new Date("2026-12-10T16:00Z"),
      agenda: ["Review pilot", "Who signs off?"], url: "https://calendar.google.com/calendar/event?eid=handoff", materials: []});
    expect(upcomingMeeting(invite, now, true)?.materials).toEqual([
      {title: "Summary", url: "https://drive.google.com/open?id=file-id"},
    ]);
    for (const change of [{visibility: "private"}, {visibility: "confidential"}, {status: "cancelled"},
      {attendees: [{self: true, responseStatus: "declined"}]}, {eventType: "outOfOffice"}, {start: {}},
      {start: {dateTime: "2026-12-10T07:30:00-06:00"}}, {htmlLink: "https://invalid.test/?eid=phish"}]) {
      expect(upcomingMeeting({...invite, ...change}, now, true)).toBeNull();
    }
  });

  it("reads the selected calendar live, following moved instances without cached data on failure", async () => {
    const moved = {...invite, start: {dateTime: "2026-12-10T07:45:00-08:00"}};
    const get = vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      expect(init.method ?? "GET").toBe("GET");
      expect(url.pathname).toBe("/calendar/v3/calendars/team%40example.org/events");
      expect(url.searchParams.get("singleEvents")).toBe("true");
      expect(url.searchParams.get("fields")).not.toContain("attachments");
      return Response.json(url.searchParams.has("pageToken") ? {accessRole: "reader", items: [moved]} :
        {accessRole: "reader", items: [{...invite, status: "cancelled"}], nextPageToken: "next"});
    });
    vi.stubGlobal("fetch", get);
    const api = new GoogleCalendarApi(async () => "token");
    const read = () => api.nextMeeting("team@example.org", false, now);
    expect((await read())?.start).toEqual(new Date("2026-12-10T15:45Z"));
    expect(get).toHaveBeenCalledTimes(2);
    get.mockResolvedValueOnce(Response.json({items: [invite], accessRole: "freeBusyReader"}));
    await expect(read()).rejects.toThrow("event access");
    get.mockResolvedValueOnce(Response.json({}, {status: 403}));
    await expect(read()).rejects.toThrow();
  });
});
