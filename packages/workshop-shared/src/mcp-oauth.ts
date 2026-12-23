// Public clients can register any name and any allowed callback. The id carries just those
// claims, never proof of identity. Revalidate them whenever an id comes back from a client.
const MAX_ID = 4096;
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?=[/?]|$)/i;

function validRedirect(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\#]/.test(value)) return false;
  const url = URL.parse(value);
  if (!url || url.username || url.password || /^[^:]+:\/\/[^/?]*@/.test(value)) return false;
  return /^https:\/\/[^/]/i.test(value) || LOOPBACK.test(value) || url.protocol === "cursor:";
}

/** Validate a dynamic registration and encode only the public metadata used for consent. */
export function registerMcpClient(input: unknown) {
  if (!input || typeof input !== "object" || !("redirect_uris" in input)) return null;
  const name = "client_name" in input ? input.client_name : "Unnamed app";
  const uris = input.redirect_uris;
  if (typeof name !== "string" || !name.trim() || name.length > 128 || /\p{Cf}|\p{Cc}/u.test(name) ||
      !Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirect)) return null;
  const metadata = { client_name: name, redirect_uris: uris };
  const bytes = new TextEncoder().encode(JSON.stringify(metadata));
  const id = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return id.length <= MAX_ID ? { ...metadata, client_id: id } : null;
}

function parseClient(id: string) {
  if (!id || id.length > MAX_ID) return null;
  try {
    const raw = atob(id.replaceAll("-", "+").replaceAll("_", "/"));
    const client = registerMcpClient(JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, c => c.charCodeAt(0)))));
    return client?.client_id === id ? client : null;
  } catch {
    return null;
  }
}

// RFC 8252 permits changing only the port, not a different spelling of the path, query or host.
function withoutPort(uri: string) {
  return uri.replace(LOOPBACK, authority => authority.replace(/:\d+$/, ""));
}

/** Check the exact request shown on the consent page, again on the server before either redirect. */
export function parseMcpAuthorization(search: string, origin: string) {
  if (search.length > 16384) return null;
  const params = new URLSearchParams(search);
  const client = parseClient(params.get("client_id") ?? "");
  const redirectUri = params.get("redirect_uri");
  const challenge = params.get("code_challenge") ?? "";
  const resource = origin + "/mcp";
  if (!client || new Set(params.keys()).size !== params.size ||
      params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      (params.has("resource") && params.get("resource") !== resource) ||
      !validRedirect(redirectUri) || !client.redirect_uris.some(uri => withoutPort(uri) === withoutPort(redirectUri))) {
    return null;
  }
  return {
    clientName: client.client_name, state: params.get("state"),
    grant: { clientId: client.client_id, redirectUri, challenge, resource },
  };
}
