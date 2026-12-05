// Who a Clerk sign-in is: what the instance's userinfo endpoint says, reduced to the one thing the
// Workshop signs a user in by, an email address Clerk has verified.

/** The user a sign-in authenticated. `email` is null unless Clerk verified the address. */
export type ClerkIdentity = {
  /** Clerk's ID for the user. */
  userId: string;
  /** The user's primary email address, when Clerk says it is verified and it can name an account. */
  email: string | null;
};

/** The longest address accepted: RFC 5321's limit on a path. */
const MAX_EMAIL_LENGTH = 254;

/**
 * One address with something on each side of a single `@`, and no whitespace, control character
 * or `:`. The Workshop's session token is `<email>:<secret>`, so an address holding a colon could
 * not sign in.
 */
const EMAIL = /^[^\s\p{Cc}:@]+@[^\s\p{Cc}:@]+$/u;

/**
 * The address a sign-in names its Workshop account by, or null when `raw` cannot name one. The
 * Workshop keys an account by this exact string, so one mailbox must always arrive spelled one
 * way: ASCII letters are folded to lower case, the folding the Workshop matches its admin list
 * under. Only ASCII is folded, because Unicode case folding maps some other characters onto ASCII
 * ones, which would let a look-alike address reach another account.
 */
export function signInEmail(raw: string): string | null {
  if (raw.length > MAX_EMAIL_LENGTH || !EMAIL.test(raw)) return null;
  return raw.replace(/[A-Z]/g, letter => letter.toLowerCase());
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
