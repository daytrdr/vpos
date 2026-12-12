import {expect, it} from "vitest";
import type {RpcPromise} from "capnweb";
import type {GatekeeperClient} from "@gadgets/workshop-shared/api";
import type {GoogleMeetingSession} from "../../gatekeeper-google/src/meeting-types";
import {startHarness} from "../src/harness.js";
import {NetworkInterceptor, type Handler} from "../src/network-interceptor.js";
import {connect, nextUsernames, signUp} from "../src/rpc-client.js";
import {FakeGoogle, googleGatekeeper} from "./google-fake.js";

it("connects one read-only Google calendar to Orbit and rechecks access for live meeting prep", async () => {
  const google = new FakeGoogle();
  const requests: string[] = [];
  let cancelled = false;
  const calendar: Handler = (url, method) => {
    if (url.origin !== "https://www.googleapis.com" || !url.pathname.startsWith("/calendar/")) return null;
    requests.push(method + " " + url.pathname);
    if (url.pathname === "/calendar/v3/users/me/calendarList/team") {
      return Response.json({id: "team", summary: "Work", accessRole: "reader"});
    }
    if (url.pathname !== "/calendar/v3/calendars/team/events") return null;
    return Response.json({accessRole: "reader", items: [{
      summary: "Pilot review", status: cancelled ? "cancelled" : "confirmed",
      start: {dateTime: new Date(Date.now() + 3600000).toISOString()},
      end: {dateTime: new Date(Date.now() + 7200000).toISOString()},
      htmlLink: "https://www.google.com/calendar/event?eid=pilot",
    }]});
  };
  const network = new NetworkInterceptor({handlers: [google.handler, calendar]});
  network.install();
  try {
    const harness = await startHarness({gatekeepers: [googleGatekeeper()]});
    try {
      const [username] = nextUsernames("orbitcalendar");
      using connection = connect(harness.url);
      using api = await signUp(connection, username!);
      const account = await google.connect(harness, api, username!, ["meeting-prep"]);
      const {id} = await api.getOrbitWorkspace();
      using ws = await api.openWorkspace(id);
      await expect(Promise.resolve(ws.newGatekeeper(account.id, "https://calendar.google.com/calendar/team/")))
        .rejects.toThrow("Meeting prep");
      using binding = await ws.newGatekeeper(account.id, "https://calendar.google.com/agenda/team/");
      if (!binding) throw new Error("Missing meeting connection");
      const calendarId = await binding.getId();
      expect((await ws.getMetadata()).orbit?.meetingPrep).toBeUndefined();
      await ws.setOrbitCalendar(calendarId);
      expect((await ws.getMetadata()).orbit?.meetingPrep).toEqual({id: calendarId, title: "Work"});
      using selected = ws.getGatekeeperById(calendarId) as RpcPromise<GatekeeperClient<GoogleMeetingSession>>;
      using session = selected.openSession();
      expect(await session.nextMeeting()).toMatchObject({title: "Pilot review"});
      cancelled = true;
      expect(await session.nextMeeting()).toBeNull();
      expect(JSON.stringify(await ws.getMetadata())).not.toContain("Pilot review");
      await api.disconnectAccount(account.id);
      await expect(Promise.resolve(session.nextMeeting())).rejects.toThrow();
      await ws.setOrbitCalendar(null);
      expect((await ws.getMetadata()).orbit?.meetingPrep).toBeUndefined();
      expect(requests).toEqual(["GET /calendar/v3/users/me/calendarList/team",
        "GET /calendar/v3/calendars/team/events", "GET /calendar/v3/calendars/team/events"]);
      expect(google.requests).toEqual([]);
      expect(network.getUnmockedCalls()).toEqual([]);
    } finally {
      await harness.server.close();
    }
  } finally {
    network.uninstall();
  }
});
