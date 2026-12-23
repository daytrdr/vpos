import { registerMcpClient } from "@gadgets/workshop-shared/mcp-oauth";
import { handoffTargetOrigin, hashPresentedSecret } from "./connect-handoff.js";
import type { UserDurableObject } from "./user.js";

const protectedPath = "/.well-known/oauth-protected-resource";
const metadataPath = "/.well-known/oauth-authorization-server";
const paths = new Set(["/mcp", protectedPath, protectedPath + "/mcp", metadataPath, "/oauth/register", "/oauth/token"]);
const grants = ["authorization_code"];
const responses = ["code"];
const noStore = { "Cache-Control": "no-store" };

function error(code: string) {
  return Response.json({ error: code }, { status: 400, headers: noStore });
}

// Both endpoints are public. Bound even a chunked body before parsing it.
async function readBody(req: Request, type: string): Promise<string | null> {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== type || !req.body) return null;
  const decoder = new TextDecoder();
  let body = "";
  for await (const chunk of req.body) {
    body += decoder.decode(chunk, { stream: true });
    if (body.length > 16384) return null;
  }
  return body + decoder.decode();
}

async function register(req: Request) {
  const body = await readBody(req, "application/json");
  if (!body) return error("invalid_client_metadata");
  let client;
  try {
    client = registerMcpClient(JSON.parse(body));
  } catch {
    return error("invalid_client_metadata");
  }
  if (!client) return error("invalid_redirect_uri");
  return Response.json({
    ...client, token_endpoint_auth_method: "none", grant_types: grants, response_types: responses,
  }, { status: 201, headers: noStore });
}

async function exchange(req: Request, resource: string, users: DurableObjectNamespace<UserDurableObject>) {
  const body = await readBody(req, "application/x-www-form-urlencoded");
  if (!body) return error("invalid_request");
  const params = new URLSearchParams(body);
  if (new Set(params.keys()).size !== params.size) return error("invalid_request");
  if (params.get("grant_type") !== "authorization_code") return error("unsupported_grant_type");
  if (params.has("resource") && params.get("resource") !== resource) return error("invalid_target");
  const verifier = params.get("code_verifier") ?? "";
  const code = /^([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(params.get("code") ?? "");
  if (!code || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return error("invalid_grant");
  let id;
  try {
    id = users.idFromString(code[1]);
  } catch {
    return error("invalid_grant");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = new Uint8Array(digest).toBase64({ alphabet: "base64url", omitPadding: true });
  const result = await users.get(id).exchangeMcpCode(
      (await hashPresentedSecret(code[2]))!, params.get("client_id") ?? "",
      params.get("redirect_uri") ?? "", challenge, resource);
  return result ? Response.json(result, { headers: noStore }) : error("invalid_grant");
}

/** Handle discovery, public-client OAuth and the protected resource. Consent itself is an SPA page. */
export async function handleMcp(req: Request, env: Cloudflare.Env,
    ctx: ExecutionContext, run: (token: string, resource: string) => Promise<Response | null>) {
  const path = new URL(req.url).pathname;
  if (!paths.has(path)) return null;
  if (env.CF_ACCESS_AUD) return new Response(null, { status: 404 });
  const issuer = handoffTargetOrigin(env);
  const resource = issuer + "/mcp";
  const method = path.startsWith("/.well-known/") ? "GET" : "POST";
  if (req.method !== method) return new Response(null, { status: 405, headers: { Allow: method } });
  if (path === metadataPath) {
    return Response.json({
      issuer, authorization_endpoint: issuer + "/oauth/authorize",
      token_endpoint: issuer + "/oauth/token", registration_endpoint: issuer + "/oauth/register",
      response_types_supported: responses, grant_types_supported: grants,
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  }
  if (path.startsWith(protectedPath)) {
    return Response.json({
      resource, resource_name: "Brandon AI", authorization_servers: [issuer], bearer_methods_supported: ["header"],
    });
  }
  if (path === "/oauth/register") return register(req);
  if (path === "/oauth/token") return exchange(req, resource, ctx.exports.UserDurableObject);

  const origin = req.headers.get("Origin");
  if (origin !== null && origin !== issuer) return new Response(null, { status: 403 });
  const auth = req.headers.get("Authorization");
  const bearer = /^Bearer +([\w-]{1,4096})$/i.exec(auth ?? "");
  if (bearer) {
    let token;
    try {
      token = new TextDecoder().decode(Uint8Array.fromBase64(bearer[1], { alphabet: "base64url" }));
    } catch {
      // Malformed bearer credentials receive the same challenge as expired ones.
    }
    if (token) {
      const result = await run(token, resource);
      if (result) return result;
    }
  }
  const challenge = `Bearer resource_metadata="${issuer}${protectedPath}/mcp"`;
  return new Response(null, { status: 401, headers: {
    "WWW-Authenticate": challenge + (auth ? ', error="invalid_token"' : ""),
  } });
}
