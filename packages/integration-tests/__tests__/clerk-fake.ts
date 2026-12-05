// Clerk, as the real Clerk gatekeeper reaches it from the integration harness: the token and
// userinfo endpoints of one instance, and the part of its authorize page a test plays itself. A
// handler module for the harness's NetworkInterceptor.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GatekeeperSpec } from "../src/harness.js";
import type { Handler } from "../src/network-interceptor.js";

/** The real gatekeeper's package, booted from the tree `build:integration-worker` validates. */
const CLERK_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../gatekeeper-clerk");
export const CLERK_WORKER = "gatekeeper-clerk";
export const CLERK_VENDOR_ID = "clerk";
const CLIENT_ID = "test-client";
const CLIENT_SECRET = "test-secret";
/** The instance's Frontend API URL. */
const CLERK_ORIGIN = "https://clerk.example.test";
/** Where browsers reach the gatekeeper, through the router, as `/gatekeeper/clerk`. */
export const CLERK_BASE_URL = "https://workshop.test/gatekeeper/clerk";

/** The gatekeeper, prebuilt rather than built by each test file; see `githubGatekeeper()`. */
export function clerkGatekeeper(): GatekeeperSpec {
  const entry = join(CLERK_DIR, ".wrangler/validate/src/clerk.ts");
  if (!existsSync(entry)) {
    throw new Error(`No validated Clerk gatekeeper at ${entry}: run ` +
      "`vp run -F @gadgets/clerk-gatekeeper build:integration-worker` first.");
  }
  return {
    binding: "CLERK",
    dir: CLERK_DIR,
    patch: config => {
      delete config.build;
      config.vars = {
        ...config.vars, BASE_URL: CLERK_BASE_URL, CLIENT_ID, CLIENT_SECRET,
        CLERK_FRONTEND_API_URL: CLERK_ORIGIN,
      };
    },
  };
}

/** What Clerk's userinfo endpoint says of one user. */
export type ClerkUser = { sub: string; email: string; email_verified: boolean };

type IssuedCode = { user: ClerkUser; codeChallenge: string; redirectUri: string };

export class FakeClerk {
  readonly #codes = new Map<string, IssuedCode>();
  readonly #tokens = new Map<string, ClerkUser>();
  #next = 1;

  /**
   * Plays the authorize page: the user signs in as `user`, and Clerk redirects back with a code.
   * @param authorizeUrl The URL the gatekeeper redirected the browser to.
   * @returns The callback URL Clerk sends the browser to.
   */
  authorize(authorizeUrl: string, user: ClerkUser): string {
    const url = new URL(authorizeUrl);
    if (`${url.origin}${url.pathname}` !== `${CLERK_ORIGIN}/oauth/authorize` ||
        url.searchParams.get("client_id") !== CLIENT_ID) {
      throw new Error(`Not this instance's authorize page: ${authorizeUrl}`);
    }
    const redirectUri = url.searchParams.get("redirect_uri")!;
    const code = `code-${this.#next++}`;
    this.#codes.set(code, { user, codeChallenge: url.searchParams.get("code_challenge")!, redirectUri });
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    return callback.toString();
  }

  readonly handler: Handler = async (url, method, headers, request) => {
    if (url.origin !== CLERK_ORIGIN) return null;
    if (method === "POST" && url.pathname === "/oauth/token") {
      // A code is refused unless it comes from this client, for the redirect URI and PKCE
      // challenge its authorize request committed to, as Clerk refuses it.
      if (headers.get("authorization") !== `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`) {
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      const form = new URLSearchParams(await request.text());
      const issued = this.#codes.get(form.get("code") ?? "");
      this.#codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (form.get("grant_type") !== "authorization_code" || !issued ||
          form.get("redirect_uri") !== issued.redirectUri || challenge !== issued.codeChallenge) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const accessToken = `access-${this.#next++}`;
      this.#tokens.set(accessToken, issued.user);
      // The ID token is unsigned: the gatekeeper reads it straight off this endpoint.
      const now = Math.floor(Date.now() / 1000);
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const claims = { iss: CLERK_ORIGIN, aud: CLIENT_ID, sub: issued.user.sub, iat: now, exp: now + 3600 };
      return Response.json({
        access_token: accessToken, token_type: "Bearer", expires_in: 86400,
        id_token: `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.signature`,
      });
    }
    if (method === "GET" && url.pathname === "/oauth/userinfo") {
      const user = this.#tokens.get(headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
      return user ? Response.json({ object: "oauth_user_info", user_id: user.sub, ...user })
        : Response.json({ error: "invalid_token" }, { status: 401 });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
}
