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
  // `sub` and nothing else: it is the claim OpenID Connect matches against the ID token's.
  const userId = info.sub;
  if (typeof userId !== "string" || userId === "") {
    throw new Error("Clerk did not say which user signed in.");
  }
  const verified = info.email_verified === true && typeof info.email === "string";
  return { userId, email: verified ? signInEmail(info.email as string) : null };
}

/** How far this Worker's clock and Clerk's may disagree about whether an ID token has expired. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** The claims of a JWT, unverified, or null when `jwt` is not three parts around a JSON object. */
function jwtClaims(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const bytes = Uint8Array.from(atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
    const claims: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    return typeof claims === "object" && claims !== null && !Array.isArray(claims)
      ? claims as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * The user an ID token names, once its claims say it is this sign-in's: issued by this Clerk
 * instance, for this OAuth application, and not expired. OpenID Connect requires the userinfo
 * answer to name the same user before it is believed (Core §5.3.2), which the caller checks.
 *
 * The signature is not checked. The token arrives in the answer to the code exchange, straight
 * from the instance's token endpoint over TLS, which OpenID Connect accepts in place of checking
 * the signature (Core §3.1.3.7); no token a browser carried is ever read here.
 * @param idToken The `id_token` of the token response, if it had one.
 * @param expected The instance's origin and the OAuth application's client ID.
 * @param now The current time, in milliseconds.
 * @returns The token's `sub`.
 * @throws When the token is missing or is not this sign-in's. The message quotes none of it.
 */
export function idTokenSubject(
    idToken: string | undefined, expected: { issuer: string; clientId: string }, now: number): string {
  if (idToken === undefined) throw new Error("Clerk sent no ID token for the sign-in.");
  const claims = jwtClaims(idToken);
  if (claims === null) throw new Error("Clerk's ID token could not be read.");
  // The instance's origin, as it is configured or with the one trailing slash a URL may carry.
  if (claims.iss !== expected.issuer && claims.iss !== `${expected.issuer}/`) {
    throw new Error("Clerk's ID token names another issuer.");
  }
  // For this application alone, or for several with this one named as the party it was issued to.
  const audiences: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(expected.clientId) ||
      (audiences.length > 1 && claims.azp !== expected.clientId)) {
    throw new Error("Clerk's ID token was issued to another application.");
  }
  if (typeof claims.exp !== "number" || claims.exp * 1000 + CLOCK_SKEW_MS <= now) {
    throw new Error("Clerk's ID token has expired.");
  }
  if (typeof claims.sub !== "string" || claims.sub === "") {
    throw new Error("Clerk's ID token names no user.");
  }
  return claims.sub;
}
