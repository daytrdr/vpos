import { expect, it } from "vitest";
import { parseMcpAuthorization, registerMcpClient } from "@gadgets/workshop-shared/mcp-oauth";

const origin = "https://workshop.example";

function authorize(registered: string, redirect = registered) {
  const client = registerMcpClient({ client_name: "My app", redirect_uris: [registered] })!;
  const query = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: redirect,
    code_challenge_method: "S256", code_challenge: "a".repeat(43),
  });
  return parseMcpAuthorization(query.toString(), origin);
}

it("permits a different loopback port and otherwise matches the literal registered URI", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const base = "http://" + host;
    expect(authorize(base + "/cb", base + ":1234/cb")).toBeTruthy();
    expect(authorize(base + ":99/cb", base + ":1234/%63b")).toBeNull();
    expect(authorize(base + "/cb", base + ":1234/cb?extra")).toBeNull();
  }
  expect(authorize("cursor://example/callback")).toBeTruthy();
  expect(authorize("https://example.com/cb")).toBeTruthy();
  expect(authorize("https://example.com/cb", "https://example.com:443/cb")).toBeNull();
  expect(authorize("http://localhost/cb", "http://127.0.0.1/cb")).toBeNull();
});

it("rejects unsafe callbacks even inside a hand-made client id", () => {
  for (const uri of [
    "javascript:alert(1)", "data:text/html,x", "file:///tmp", "//example.com", "http://example.com",
    "http://localhost.evil", "http://127.1", "https://user:pw@example.com", "https://example.com/#",
    "cursor://me@example.com", "https://example.com\\@evil.com", "https://example.com/#foo",
  ]) {
    const metadata = { client_name: "App", redirect_uris: [uri] };
    expect(registerMcpClient(metadata)).toBeNull();
    const query = new URLSearchParams({
      response_type: "code", client_id: btoa(JSON.stringify(metadata)).replace(/=+$/, ""),
      redirect_uri: uri, code_challenge_method: "S256", code_challenge: "a".repeat(43),
    });
    expect(parseMcpAuthorization(query.toString(), origin)).toBeNull();
  }
});
