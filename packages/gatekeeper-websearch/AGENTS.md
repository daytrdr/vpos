# Web Search

Web Search — an auto-provisioned gatekeeper whose account provides an ambient `WEB_SEARCH` singleton.
The README is the design record.

- It searches the public web through its own Workers AI binding and the AI Gateway its
  `CF_AI_GATEWAY` var names. `BACKEND` in `src/search.ts` picks the route: `"openrouter"` (this
  branch's default: OpenRouter's web search tool, Exa engine, billed to the gateway's stored
  OpenRouter key) or `"ceramic"` (Cloudflare's `websearch()`, provider pinned to Ceramic, billed to
  AI Gateway credits or a Ceramic key). The deploy service sets that
  var to the instance's gateway, the backend's; anywhere else it defaults to the account's `default`
  gateway.
- Each query is recorded as an observation *before* it is sent. A workspace that has observed
  restricted data can still search: unlike a `webFetch` URL, the query can only go to the pinned
  provider.
- Preinstalled on every deploy like Scheduled Tasks. Every search is billed outside the model spend
  limits: with OpenRouter, to the OpenRouter key (about $0.0074 a search); with Ceramic, to the
  account's AI Gateway credits unless that gateway holds a Ceramic key, which Ceramic then bills.
