import type { GoogleMeeting } from "./meeting-types";

/** Only the fields requested by the read-only event listing. */
export type Invitation = {
  summary?: string;
  status?: string;
  visibility?: string;
  eventType?: string;
  start?: {dateTime?: string};
  end?: {dateTime?: string};
  htmlLink?: string;
  description?: string;
  attendees?: {self?: boolean, responseStatus?: string}[];
  attachments?: {title?: string, fileUrl?: string}[];
};

const plain = (text = "") => text.replace(/<[^>]*>/g, " ").replace(/https?:\/\/\S+/gi, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 180);

function materials(event: Invitation) {
  return (event.attachments ?? []).flatMap(({fileUrl, title}) => {
    const link = URL.parse(fileUrl ?? "");
    if (!link || link.protocol !== "https:" || link.username || link.password) return [];
    const id = link.host === "drive.google.com"
      ? (link.pathname === "/open" ? link.searchParams.get("id") : link.pathname.match(/^\/file\/d\/([\w-]+)/)?.[1])
      : link.host === "docs.google.com" ? link.pathname.match(/^\/(?:document|spreadsheets|presentation)\/d\/([\w-]+)/)?.[1] : null;
    if (!id || !/^[\w-]{1,200}$/.test(id)) return [];
    return [{title: plain(title) || "Attached file", url: "https://drive.google.com/open?id=" + id}];
  }).slice(0, 5);
}

/** Project a fresh Google result before it crosses the binding. Never return attendee data. */
export function upcomingMeeting(event: Invitation, now: number, includeLinks: boolean): GoogleMeeting | null {
  if (event.status !== "confirmed" || (event.eventType && event.eventType !== "default") ||
      (event.visibility && !["default", "public"].includes(event.visibility)) ||
      event.attendees?.some(a => a.self && a.responseStatus === "declined")) return null;
  const start = new Date(event.start?.dateTime ?? ""), end = new Date(event.end?.dateTime ?? "");
  if (!(start.getTime() > now && start.getTime() < now + 86400000 && end > start)) return null;
  const link = URL.parse(event.htmlLink ?? "");
  const id = link?.searchParams.get("eid");
  const title = plain(event.summary);
  if (!title || !link || !["https://www.google.com", "https://calendar.google.com"].includes(link.origin) ||
      !id || !/^[\w=-]{1,1500}$/.test(id)) return null;
  const agenda = (event.description ?? "").slice(0, 8000)
      .replace(/<(?:br\s*\/?|\/p|\/div|\/li)>/gi, "\n").split(/[\r\n]+/).map(plain)
      .filter(line => line && !/^agenda:?$/i.test(line)).slice(0, 4);
  return {title, start, end, url: "https://calendar.google.com/calendar/event?eid=" + encodeURIComponent(id),
    agenda, materials: includeLinks ? materials(event) : []};
}
