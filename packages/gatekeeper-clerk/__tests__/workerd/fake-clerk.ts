// A fake Clerk instance: the token and userinfo endpoints a sign-in calls, installed over the
// global `fetch`, and the part of the authorize page a test plays itself (issuing a code for the
// authorize request the gatekeeper redirected to).

import { vi } from "vitest";
import { pkceChallenge } from "@gadgets/gatekeeper-kit/oauth-client";

/** The instance `vitest.worker.config.ts` points the gatekeeper at. */
export const CLERK_ORIGIN = "https://clerk.example.test";

/** A userinfo response, as Clerk documents it. */
export type FakeUser = {
  sub: string;
  email?: unknown;
  email_verified?: unknown;
  [claim: string]: unknown;
};

/** A user whose address Clerk has verified. */
export const ALICE: FakeUser = {
  object: "oauth_user_info", sub: "user_alice", user_id: "user_alice",
  email: "alice@example.test", email_verified: true,
};

export type FakeRequest = { method: string; url: URL; headers: Headers; body: string };

const base64url = (text: string) => btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** An ID token with `claims`. Unsigned: the gatekeeper reads it straight off the token endpoint. */
export function idToken(claims: Record<string, unknown>): string {
  return `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}.signature`;
}

/** The claims Clerk puts in the ID token of a sign-in as `sub`. */
export function idTokenClaims(sub: string): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return { iss: CLERK_ORIGIN, aud: "test-client-id", sub, iat: now, exp: now + 3600 };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

export class FakeClerk {
  readonly requests: FakeRequest[] = [];
  /** Each issued code: the user it authorizes, and what its authorize request committed to. */
  readonly codes = new Map<string, { user: FakeUser; codeChallenge: string; redirectUri: string }>();
  /** Which user each access token belongs to. */
  readonly tokens = new Map<string, FakeUser>();
  /** Answers the token endpoint instead of the built-in exchange. */
  tokenResponse?: () => Response;
  /** The ID token a code exchange returns for `user`, instead of one naming that user. */
  idTokenFor?: (user: FakeUser) => string | undefined;
  /** Answers the userinfo endpoint instead of the built-in lookup. */
  userInfoResponse?: () => Response;
  #next = 1;

  install(): this {
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => this.#handle(input, init));
    return this;
  }

  /** Requests to `path`, oldest first. */
  to(path: string): FakeRequest[] {
    return this.requests.filter(request => request.url.pathname === path);
  }

  /**
   * Plays the authorize page: the user signs in as `user`, and Clerk redirects back with a code.
   * @param authorizeUrl The URL the gatekeeper redirected the browser to.
   * @returns The callback URL Clerk sends the browser to.
   */
  authorize(authorizeUrl: string, user: FakeUser): string {
    const url = new URL(authorizeUrl);
    const redirectUri = url.searchParams.get("redirect_uri")!;
    const code = `code-${this.#next++}`;
    this.codes.set(code, { user, codeChallenge: url.searchParams.get("code_challenge")!, redirectUri });
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    return callback.toString();
  }

  async #handle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== CLERK_ORIGIN) throw new Error(`Unexpected request to ${url.origin}`);
    // Decoded by hand: `text()` warns about a form-encoded body.
    const body = new TextDecoder().decode(await request.arrayBuffer());
    const recorded = { method: request.method, url, headers: request.headers, body };
    this.requests.push(recorded);

    if (request.method === "POST" && url.pathname === "/oauth/token") {
      return this.tokenResponse?.() ?? await this.#exchange(recorded);
    }
    if (request.method === "GET" && url.pathname === "/oauth/userinfo") {
      if (this.userInfoResponse) return this.userInfoResponse();
      const user = this.tokens.get(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
      return user ? json(user) : json({ error: "invalid_token" }, 401);
    }
    return json({ error: "not_found" }, 404);
  }

  /** The code exchange, refusing what Clerk would: a wrong client, redirect URI or PKCE verifier. */
  async #exchange({ headers, body }: FakeRequest): Promise<Response> {
    if (headers.get("authorization") !== `Basic ${btoa("test-client-id:test-client-secret")}`) {
      return json({ error: "invalid_client" }, 401);
    }
    const form = new URLSearchParams(body);
    const issued = this.codes.get(form.get("code") ?? "");
    this.codes.delete(form.get("code") ?? "");
    if (form.get("grant_type") !== "authorization_code" || !issued ||
        form.get("redirect_uri") !== issued.redirectUri ||
        await pkceChallenge(form.get("code_verifier") ?? "").catch(() => "") !== issued.codeChallenge) {
      return json({ error: "invalid_grant" }, 400);
    }
    const accessToken = `access-${this.#next++}`;
    this.tokens.set(accessToken, issued.user);
    return json({
      access_token: accessToken, token_type: "Bearer", expires_in: 86400,
      refresh_token: `refresh-${this.#next++}`, scope: "openid email",
      id_token: this.idTokenFor ? this.idTokenFor(issued.user) : idToken(idTokenClaims(issued.user.sub)),
    });
  }
}
