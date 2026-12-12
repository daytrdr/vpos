/** A plain-text follow-up with explicit To addresses. */
export type FollowUpMail = {to: string[]; subject: string; text: string};

/** The state of one follow-up, scoped to its connected mailbox. */
export type FollowUpMailStatus =
  | {state: "empty" | "uncertain" | "missing"}
  | {state: "pending"; messageId: string; mail: FollowUpMail; attempted: boolean}
  | {state: "saved"; messageId: string};

/** A compose-only connection. A source identifies one follow-up, even across retries. */
export interface GmailDraftsSession {
  /** Prepare the follow-up for this source. Does not send email. */
  prepare(source: string, mail: FollowUpMail): Promise<void>;
  /** Check only the draft prepared for this source. */
  status(source: string): Promise<FollowUpMailStatus>;
}
