#!/usr/bin/env node

// The Workshop as an MCP server over stdio, for an MCP client on this machine:
// `node packages/workshop-mcp/src/main.ts [--url <origin>]`. The instance and the sign-in are chosen
// as `cf-os api` chooses them (packages/api-cli/src/session.ts), with secrets only ever read from the
// environment. stdout carries the protocol, so nothing else may write to it.

import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { resolveAuth, resolveTarget } from "@gadgets/api-cli/src/session.ts";
import { createServer } from "./server.ts";

try {
  const { values } = parseArgs({ options: { url: { type: "string" } } });
  const target = resolveTarget(values.url, process.env);
  const auth = resolveAuth({}, process.env, target.origin);
  serveStdio(() => createServer(target, auth));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 2;
}
