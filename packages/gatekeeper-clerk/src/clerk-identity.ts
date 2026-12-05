// Who a Clerk sign-in is: what the instance's userinfo endpoint says, reduced to the one thing the
// Workshop signs a user in by, an email address Clerk has verified.

/** The user a sign-in authenticated. `email` is null unless Clerk verified the address. */
export type ClerkIdentity = {
  /** Clerk's ID for the user. */
  userId: string;
  /** The user's primary email address, when Clerk says it is verified and it can name an account. */
  email: string | null;
};

/** The longest address accepted: RFC 5321's limit on a path, in the octets it is sent as. */
const MAX_EMAIL_BYTES = 254;

const WORD = String.raw`\p{L}\p{N}\p{M}`;
/** A run of the characters a mailbox name is made of: RFC 5322's `atext`, or a non-ASCII letter. */
const ATOM = `[${WORD}!#$%&'*+/=?^_\`{|}~-]+`;
/** One label of a domain name. */
const LABEL = `[${WORD}](?:[${WORD}-]*[${WORD}])?`;

/**
 * One mailbox at one domain: dot-separated atoms, `@`, and two or more dot-separated labels. That
 * leaves out whitespace, a comma (two addresses), and `:`, which matters most: the Workshop's
 * session token is `<email>:<secret>`, so an address holding a colon could not sign in.
 */
const EMAIL = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})+$`, "u");

/**
 * The subaddress of a Clerk test address. In an instance's test mode, on by default for a
 * development instance, Clerk verifies any such address with a fixed code and sends no email, so
 * its `email_verified` proves nothing about who holds the mailbox.
 */
const TEST_SUBADDRESS = "+clerk_test";

/**
 * The address a sign-in names its Workshop account by, or null when `raw` cannot name one. The
 * Workshop keys an account by this exact string, so one mailbox must always arrive spelled one
 * way: ASCII letters are folded to lower case, the folding the Workshop matches its admin list
 * under. Only ASCII is folded, because Unicode case folding maps some other characters onto ASCII
 * ones, which would let a look-alike address reach another account.
 */
export function signInEmail(raw: string): string | null {
  if (raw.length > MAX_EMAIL_BYTES || !EMAIL.test(raw)) return null;
  if (new TextEncoder().encode(raw).length > MAX_EMAIL_BYTES) return null;
  const email = raw.replace(/[A-Z]/g, letter => letter.toLowerCase());
  return email.includes(TEST_SUBADDRESS) ? null : email;
}

/**
 * Reads the user out of a userinfo response.
 * @param body The parsed JSON body of Clerk's `/oauth/userinfo`.
 * @returns The user, with an email only when `email_verified` is exactly `true`: the Workshop keys
 * accounts by email, so an address Clerk has not verified would let its claimant take over the
 * account of whoever really owns it.
 * @throws When the response does not name a user.
 */
export function identityFromUserInfo(body: unknown): ClerkIdentity {
  const info = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
  const userId = typeof info.sub === "string" && info.sub !== "" ? info.sub : info.user_id;
  if (typeof userId !== "string" || userId === "") {
    throw new Error("Clerk did not say which user signed in.");
  }
  const verified = info.email_verified === true && typeof info.email === "string";
  return { userId, email: verified ? signInEmail(info.email as string) : null };
}
