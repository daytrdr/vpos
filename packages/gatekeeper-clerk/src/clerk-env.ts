// Configuration of the Clerk gatekeeper: the Worker's environment, and the Clerk instance and
// OAuth application it names.

import { stripTrailingSlashes } from "@gadgets/workshop-shared/gatekeeper";
import type { PreviewOAuthEnv } from "@gadgets/gatekeeper-kit/preview-oauth";

/** The vendor id: the router's `/gatekeeper/clerk/` path segment, and the log attribution. */
export const VENDOR_ID = "clerk";

/** The Worker's environment. Sign-in is refused until the OAuth application and instance are set. */
export type Env = Cloudflare.Env & PreviewOAuthEnv & {
  /** This Worker's public base URL, ending in `/gatekeeper/clerk`. */
  BASE_URL?: string;
  /** The Clerk OAuth application's client ID. */
  CLIENT_ID?: string;
  /** The Clerk OAuth application's client secret. */
  CLIENT_SECRET?: string;
  /**
   * The Clerk instance's Frontend API URL, such as `https://clerk.example.com` or
   * `https://verb-noun-00.clerk.accounts.dev`. It serves the instance's OAuth endpoints.
   */
  CLERK_FRONTEND_API_URL?: string;
  /**
   * The page where users manage their Clerk account, when it is not the instance's Account Portal:
   * an `https` URL, or any other value, such as `none`, for no page. See `accountUrl`.
   */
  CLERK_ACCOUNT_URL?: unknown;
};

/**
 * What a sign-in asks Clerk for: `openid` for an OpenID Connect sign-in, and `email` for the
 * address and whether Clerk verified it. Nothing else about the user is read.
 */
export const SCOPES = ["openid", "email"] as const;

/** The Clerk OAuth application this Worker signs users in with, and the instance's endpoints. */
export type ClerkConfig = {
  clientId: string;
  clientSecret: string;
  /** The instance's origin, which its ID tokens name as their issuer. */
  issuer: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  /** The instance's page where a user manages their Clerk account, when it has one we can name. */
  accountUrl?: string;
};

/**
 * The instance's origin, when `raw` is one: an `https` URL with no credentials, path, query or
 * fragment. The OAuth endpoints live at fixed paths under it, so anything more is a mistake, and a
 * plain `http` URL would send the client secret in the clear.
 */
function frontendApiOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (stripTrailingSlashes(url.pathname) !== "" || url.search || url.hash) return null;
  return url.origin;
}

/**
 * The page where a user manages their Clerk account, for the Workshop to link to. By default it is
 * the user profile page of the instance's Account Portal: Clerk serves a production instance's
 * Frontend API at `clerk.<domain>` and its portal at `accounts.<domain>`, and a development
 * instance's at `<slug>.clerk.accounts.dev` and `<slug>.accounts.dev`. A Frontend API under any
 * other name, or on a port of its own, has no default.
 *
 * `CLERK_ACCOUNT_URL` replaces the default whenever it is set, for an instance whose portal is
 * turned off: with an `https` URL, or with no page at all when it is anything else. A variable may
 * be bound as JSON, so a value that is not text is one of those; a mistake here must cost the link
 * and never the sign-in.
 */
function accountUrl(env: Env, origin: string): string | undefined {
  const override = env.CLERK_ACCOUNT_URL;
  if (override !== undefined) {
    const url = typeof override === "string" ? URL.parse(override.trim()) : null;
    return url?.protocol === "https:" ? url.href : undefined;
  }
  const { hostname, port } = new URL(origin);
  if (port !== "") return undefined;
  const development = /^([a-z0-9-]+)\.clerk\.accounts\.dev$/.exec(hostname);
  if (development) return `https://${development[1]}.accounts.dev/user`;
  const production = /^clerk\.((?:[a-z0-9-]+\.)+[a-z0-9-]+)$/.exec(hostname);
  return production ? `https://accounts.${production[1]}/user` : undefined;
}

/** The configured OAuth application, or null while a setting is missing or malformed. */
export function clerkConfig(env: Env): ClerkConfig | null {
  const origin = frontendApiOrigin(env.CLERK_FRONTEND_API_URL ?? "");
  if (!env.CLIENT_ID || !env.CLIENT_SECRET || origin === null) return null;
  return {
    clientId: env.CLIENT_ID,
    clientSecret: env.CLIENT_SECRET,
    issuer: origin,
    authorizeUrl: `${origin}/oauth/authorize`,
    tokenUrl: `${origin}/oauth/token`,
    userInfoUrl: `${origin}/oauth/userinfo`,
    accountUrl: accountUrl(env, origin),
  };
}

/** This Worker's public base URL, without a trailing slash. */
export function getBaseUrl(env: Env): string {
  return stripTrailingSlashes(env.BASE_URL || "http://localhost:8787/gatekeeper/clerk");
}

/** The path this Worker is served under, empty when it is the origin's root. */
export function getBasePath(env: Env): string {
  const path = new URL(getBaseUrl(env)).pathname;
  return path === "/" ? "" : path;
}

/** The OAuth callback registered with the Clerk OAuth application. */
export function getRedirectUri(env: Env): string {
  return `${getBaseUrl(env)}/oauth`;
}
