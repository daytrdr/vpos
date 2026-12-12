/** The next confirmed, timed meeting. The event title and agenda are untrusted invitation text. */
export type GoogleMeeting = {
  title: string;
  start: Date;
  end: Date;
  url: string;
  agenda: string[];
  /** Links to attached Google files, only when the owner opted in. No document contents. */
  materials: {title: string, url: string}[];
};

/** Read-only access to the selected calendar's next meeting. */
export interface GoogleMeetingSession {
  /** Look ahead 24 hours. Skips private, cancelled, declined and all-day events. */
  nextMeeting(): Promise<GoogleMeeting | null>;
}
