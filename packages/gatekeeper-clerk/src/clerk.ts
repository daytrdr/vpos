// The Clerk gatekeeper: signs users in to the Workshop through a Clerk instance, and does nothing
// else. Clerk is an identity provider, with no data for an agent to read, so this vendor offers no
// resources, which hides it from the Workshop's connectors, and it refuses any connect that is not
// a sign-in.
//
// A sign-in is one OAuth authorization-code flow, held by a `SignInAttempt` Durable Object from the
// link the Workshop opens to Clerk's callback. The callback exchanges the code, asks Clerk who the
// user is, and hands the Workshop an account that answers with the user's verified email. Clerk's
// tokens are used for that one question and never stored, and the attempt deletes itself whether
// it succeeded or not, so nothing is left to reconnect, refresh or revoke.

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type {
  AccountDescription,
  ConnectHandoff,
  Gatekeeper,
  GatekeeperConnectCallback,
  GatekeeperConnectOptions,
  GatekeeperUser,
  GatekeeperUserVerifier,
  GatekeeperVendor as GatekeeperVendorIface,
  ResourceConfiguratorFrame,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { workerVersionTag } from "@gadgets/workshop-shared/gatekeeper";
import { advanceToOAuth, claimOAuth, putInitiation } from "@gadgets/gatekeeper-kit/connect-handshake";
import { CONNECT_TIMEOUT_MS, NONCE_BYTES, generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  connectHandoffPageHtml, errorPageHtml, htmlResponse, INVALID_LINK_HTML,
} from "@gadgets/gatekeeper-kit/connect-pages";
import { OAuthClient, OAuthResponseError, createPkce } from "@gadgets/gatekeeper-kit/oauth-client";
import { PreviewOAuth, PreviewOAuthConfigurationError } from "@gadgets/gatekeeper-kit/preview-oauth";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import {
  SCOPES, VENDOR_ID, clerkConfig, getBasePath, getBaseUrl, getRedirectUri,
  type ClerkConfig, type Env,
} from "./clerk-env";
import { idTokenSubject, identityFromUserInfo, type ClerkIdentity } from "./clerk-identity";
import { obsContext } from "./observability";

const logger = obsContext.createLogger({ component: "gatekeeper.clerk", vendorId: VENDOR_ID });

/** How long Clerk is given to answer who the user is. */
const USER_INFO_TIMEOUT_MS = 30_000;
/** The most a userinfo response may weigh; a real one is a few hundred bytes. */
const USER_INFO_MAX_BYTES = 64 * 1024;

const NOT_CONFIGURED_HTML = errorPageHtml(
  "Clerk sign-in is not configured",
  "Set this gatekeeper's Clerk OAuth client ID and secret, and its Clerk Frontend API URL.");

const SIGN_IN_FAILED_HTML = errorPageHtml(
  "Sign-in failed", "Go back to the sign-in page and start again.");

/** What a sign-in carries from the authorize redirect to the callback. */
type AuthorizeState = {
  codeVerifier: string;
  /** The `redirect_uri` the authorize request carried, which the code exchange must repeat. */
  redirectUri: string;
};

/** The codes RFC 6749 §5.2 lets a token endpoint refuse with. */
const TOKEN_ERROR_CODES = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type",
  "invalid_scope",
]);

/**
 * A failed code exchange as an error that is safe to log. The kit's error message carries whatever
 * well-formed `error` code the token endpoint sent, and an email address or a token is well formed
 * too, so the code is kept only when it is one the standard defines.
 */
function exchangeFailure(error: unknown): unknown {
  if (!(error instanceof OAuthResponseError)) return error;
  const code = error.oauthError !== undefined && TOKEN_ERROR_CODES.has(error.oauthError)
    ? error.oauthError : "no standard error code";
  return new Error(`Clerk refused the sign-in code (HTTP ${error.httpStatus}, ${code}).`);
}

/** The Clerk OAuth application's client: HTTP Basic credentials, as Clerk's metadata advertises. */
function oauthClient(config: ClerkConfig): OAuthClient {
  return new OAuthClient({
    label: "Clerk",
    client: { method: "basic", id: config.clientId, secret: config.clientSecret },
    authorizationEndpoint: config.authorizeUrl,
    tokenEndpoint: config.tokenUrl,
  });
}

/** Asks Clerk who the access token's user is. */
async function fetchIdentity(config: ClerkConfig, accessToken: string): Promise<ClerkIdentity> {
  const response = await fetch(config.userInfoUrl, {
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    // A followed redirect would carry the token to wherever it points.
    redirect: "manual",
    signal: AbortSignal.timeout(USER_INFO_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Clerk refused to say who signed in (HTTP ${response.status}).`);
  }
  const text = await readTextCapped(response, USER_INFO_MAX_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // The parser's own message quotes the body, which may name the user.
    throw new Error("Clerk's answer about who signed in was not JSON.");
  }
  return identityFromUserInfo(body);
}

/** The OAuth callback policy: direct in production, a relay through the stable Worker on a preview. */
function previewOAuthFor(env: Env): PreviewOAuth | Response {
  try {
    return new PreviewOAuth({ callbackUri: getRedirectUri(env), env });
  } catch (error) {
    return new Response(
      error instanceof Error ? error.message : "The Clerk OAuth callback is not configured.",
      { status: 503 });
  }
}

/** The attempt a sign-in link or callback state names; null when the id is not one of ours. */
function attemptFor(ctx: ExecutionContext, doId: string): DurableObjectStub<SignInAttempt> | null {
  try {
    return ctx.exports.SignInAttempt.get(ctx.exports.SignInAttempt.idFromString(doId));
  } catch {
    return null;
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const basePath = getBasePath(env);
    // Not under BASE_URL: answered without quoting the path, which may be a sign-in link's.
    if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) {
      return new Response("Not Found", { status: 404 });
    }

    const relPath = url.pathname.slice(basePath.length);
    const path = relPath.slice(1).split("/");

    // The sign-in link: sends the browser to Clerk.
    if (path.length === 2 && path[0].length === 64 && path[1].length === NONCE_BYTES * 2) {
      const config = clerkConfig(env);
      if (config === null) return htmlResponse(NOT_CONFIGURED_HTML, 503);
      const previewOAuth = previewOAuthFor(env);
      if (previewOAuth instanceof Response) return previewOAuth;
      const begun = await attemptFor(ctx, path[0])?.beginOAuthFlow(path[1], previewOAuth.redirectUri);
      if (!begun) return htmlResponse(INVALID_LINK_HTML);
      const authorize = oauthClient(config).authorizationUrl({
        redirectUri: previewOAuth.redirectUri,
        state: await previewOAuth.createAuthorizationState(
          { userObjectId: path[0], oauthNonce: begun.oauthNonce }),
        scopes: SCOPES,
        codeChallenge: begun.codeChallenge,
      });
      return Response.redirect(authorize.toString(), 302);
    }

    // Clerk's callback: finishes the sign-in, or ends it.
    if (relPath === "/oauth") {
      const previewOAuth = previewOAuthFor(env);
      if (previewOAuth instanceof Response) return previewOAuth;
      let doId: string;
      let oauthNonce: string;
      try {
        const result = await previewOAuth.handleCallback(url);
        if (result.kind === "relay") return result.response;
        ({ userObjectId: doId, oauthNonce } = result.state);
      } catch (error) {
        if (error instanceof PreviewOAuthConfigurationError) return new Response(error.message, { status: 500 });
        return new Response("Error: malformed state", { status: 400 });
      }
      const attempt = attemptFor(ctx, doId);
      if (attempt === null) return new Response("Error: malformed state", { status: 400 });

      if (url.searchParams.get("error")) {
        // The refusal ends the attempt: its nonce is consumed so a replayed callback cannot resume it.
        if (!await attempt.abandon(oauthNonce)) return htmlResponse(INVALID_LINK_HTML);
        return htmlResponse(errorPageHtml(
          "Sign-in was not completed", "Go back to the sign-in page and start again."), 400);
      }
      const code = url.searchParams.get("code");
      if (!code) return new Response("Error: no 'code' provided", { status: 400 });

      let handoff: ConnectHandoff | null;
      try {
        handoff = await attempt.acceptAuthCode(code, oauthNonce);
      } catch (error) {
        // These errors name a status or a standard OAuth error code, never a token or a response body.
        logger.error("clerk sign-in failed", { event: "clerk.signin.failed", error });
        return htmlResponse(SIGN_IN_FAILED_HTML, 502);
      }
      if (handoff === null) return htmlResponse(INVALID_LINK_HTML);
      return htmlResponse(connectHandoffPageHtml(handoff));
    }

    return new Response("Not Found", { status: 404 });
  },
};

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "Clerk",
      url: "https://clerk.com",
      tagline: "Sign in with your Clerk account",
      description: "Signs users in to this deployment through its Clerk instance.",
      providesAuth: true,
      accountUrl: clerkConfig(this.env)?.accountUrl,
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  /**
   * Starts a sign-in. Clerk has nothing an agent could be granted, so a connect that asks for
   * anything but sign-in is refused rather than left as an account with nothing in it.
   */
  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>,
                       options?: GatekeeperConnectOptions): Promise<{ url: string }> {
    if (options?.scopes !== "auth") {
      throw new Error("Clerk signs users in to this deployment; it has no account to connect.");
    }
    const id = this.ctx.exports.SignInAttempt.newUniqueId();
    const initiationNonce = generateNonce();
    await this.ctx.exports.SignInAttempt.get(id).begin(callback, initiationNonce);
    return { url: `${getBaseUrl(this.env)}/${id.toString()}/${initiationNonce}` };
  }

  /** None: a vendor with no resources is not offered as a connector. */
  async getSupportedResources(): Promise<SupportedResource[]> {
    return [];
  }

  async getTypeScriptTypes(): Promise<string> {
    return "";
  }
}

/**
 * One sign-in, from the link the Workshop opens to Clerk's callback. It holds the Workshop's
 * callback and the handshake's nonce, and deletes itself when the sign-in ends or an hour passes.
 */
export class SignInAttempt extends DurableObject<Env> {
  /** Arms the attempt with the Workshop's callback and the nonce its link carries. */
  async begin(callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + CONNECT_TIMEOUT_MS);
    this.ctx.storage.kv.put("callback", callback);
    putInitiation(this.ctx.storage.kv, initiationNonce, Date.now());
  }

  /** Swaps the link's nonce for the OAuth-stage nonce and mints this flow's PKCE verifier. */
  async beginOAuthFlow(initiationNonce: string, redirectUri: string):
      Promise<{ oauthNonce: string; codeChallenge: string } | null> {
    const pkce = await createPkce();
    const oauthNonce = advanceToOAuth<AuthorizeState>(this.ctx.storage.kv, initiationNonce, Date.now(), {
      codeVerifier: pkce.codeVerifier,
      redirectUri,
    });
    return oauthNonce === null ? null : { oauthNonce, codeChallenge: pkce.codeChallenge };
  }

  /** Ends an attempt Clerk refused; returns whether `oauthNonce` named the live one. */
  async abandon(oauthNonce: string): Promise<boolean> {
    if (claimOAuth(this.ctx.storage.kv, oauthNonce, Date.now()) === null) return false;
    await this.#forget();
    return true;
  }

  /**
   * Finishes the sign-in: exchanges the code, asks Clerk who the user is, and hands the Workshop
   * an account that answers with the user's verified email. The tokens stay in this call, and the
   * attempt is deleted however it ends, since its nonce is spent and nothing can resume it.
   * @returns The handoff for the page the browser lands on, or null when the callback's nonce
   * doesn't match.
   */
  async acceptAuthCode(code: string, oauthNonce: string): Promise<ConnectHandoff | null> {
    const kv = this.ctx.storage.kv;
    const state = claimOAuth<AuthorizeState>(kv, oauthNonce, Date.now());
    if (state === null) return null;
    try {
      const callback = kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
      const config = clerkConfig(this.env);
      if (callback === undefined || config === null) throw new Error("The Clerk sign-in is not configured.");
      const tokens = await oauthClient(config).exchangeCode({
        code, redirectUri: state.redirectUri, codeVerifier: state.codeVerifier,
      }).catch((error: unknown) => { throw exchangeFailure(error); });
      const subject = idTokenSubject(tokens.idToken, config, Date.now());
      const identity = await fetchIdentity(config, tokens.accessToken);
      // The userinfo answer is believed only about the user the ID token named.
      if (identity.userId !== subject) {
        throw new Error("Clerk's answer about who signed in names another user than its ID token.");
      }
      logger.info("clerk sign-in authenticated", {
        event: "clerk.signin.authenticated", outcome: identity.email === null ? "no_verified_email" : "ok",
      });
      return await callback.complete(this.ctx.exports.GatekeeperUserImpl({ props: identity }));
    } finally {
      await this.#forget();
    }
  }

  async alarm(): Promise<void> {
    // The sign-in was never finished.
    await this.#forget();
  }

  /** Deletes everything in one step: `deleteAll()` takes the alarm with the stored attempt. */
  async #forget(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

/**
 * The account a finished sign-in hands the Workshop: who Clerk said the user is, carried in the
 * entrypoint's own props, which only this Worker can mint. It holds no credentials and no storage.
 */
@validateRpc()
export class GatekeeperUserImpl extends WorkerEntrypoint<Env, ClerkIdentity> implements GatekeeperUser {
  async describe(): Promise<AccountDescription> {
    return { displayName: this.ctx.props.email ?? "Clerk user", avatar: { url: "" } };
  }

  /** The user's email, when Clerk verified it; see `identityFromUserInfo`. */
  async getAuthenticatedEmail(): Promise<string | null> {
    return this.ctx.props.email;
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return [];
  }

  async getGatekeeperClassFor(_url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    throw new Error("Clerk signs users in; it has no resources to connect.");
  }

  async startResourceConfigurator(_resourceTypeId: string): Promise<ResourceConfiguratorFrame> {
    throw new Error("Clerk signs users in; it has no resources to connect.");
  }

  /** Nothing to revoke: the sign-in kept no credentials. */
  async revoke(): Promise<void> {}

  async reconnect(): Promise<{ url: string }> {
    throw new Error("A Clerk sign-in can't be reconnected. Sign in again.");
  }

  async commitReconnect(_stageId: string): Promise<void> {
    throw new Error("A Clerk sign-in can't be reconnected. Sign in again.");
  }

  async ensureResources(_resourceTypeIds: string[]): Promise<{ url?: string }> {
    return {};
  }

  /** There is no Clerk binding whose reads an observer's access could be checked against. */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    throw new Error("Clerk signs users in; it has no data to verify access to.");
  }
}
