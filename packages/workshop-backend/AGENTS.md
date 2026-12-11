# Workshop backend

The Gadgets Workshop server on Cloudflare Workers: the **kernel**, held to the bar in the root
`AGENTS.md` (The kernel).

## Worktree replicas

See [`../../docs/worktree-replicas.md`](../../docs/worktree-replicas.md) before changing
worktree Git transport or replica synchronization. A replica's sync must keep step
transactionality (see `plans/tree-sync-replicas.md`): the kernel only knows snapshots and
submissions bound to an `executeCode` call. Guest paths, mount names, command approvals and
process lifetimes belong to the gatekeeper.

## Bundled blueprints

The backend installs the **bundled blueprints** from `@gadgets/bundled-blueprints` on a deployment's
first `/api` request, and offers them as the deployment's standard output formats.
`scripts/build-bundled-blueprints.ts` generates the gitignored `src/generated/bundled-blueprints.ts`
they are installed from, which holds each blueprint's manifest and built files
(`BUNDLED_BLUEPRINTS_DIR` overrides the source directory), so `build` and `test` both run the
generator first; `pnpm import:bundled-blueprint` updates or adds a blueprint from a Workshop export,
of either `.gadget` version.

Installing one (`src/bundled-blueprints.ts`) stores it as any published blueprint is stored: a git
commit of its files, as a packfile at `<blueprintId>/<commitId>` in R2, named by `metadata.commitId`
in KV (see `docs/blueprints.md`). The commit is a *snapshot release* (`buildSnapshotRelease` in
`src/blueprint-release.ts`): parentless, with a fixed author, date and message, so it depends on the
files alone. Every deployment therefore derives the same commit from the same files, and the
installer never reads what was installed before. The cost is that a bundled blueprint's versions are
not chained to one another as a published blueprint's releases are. A gadget made from one still
takes its updates, merged against the release the gadget last took.

## Agent tracing

Agent turns emit the Workers trace spans Cloudflare's Agents dashboard reads (`src/agent-tracing.ts`):
`invoke_agent` per turn, `chat` per model request, `execute_tool` per tool call, and `tool_approval`
when an agent's action waits for a manual decision and when it is approved or denied. They carry
token counts, including cache reads and writes, but never prompts, responses or tool data. A span
belongs to the invocation that opened it, and once a Durable Object invocation has returned, the next
event the object receives ends its trace. So a turn keeps all its spans only while the request that
started it (usually the browser session) stays open.

## Agents and their runs

A run is a chat an agent spawner started (`isAgentRun`). It records its spawner (`spawnerId`),
which is its agent, and the gadget whose code started it (`spawnedByGadgetId`); a gadget's hook
firing cannot be told from its UI, so no run names a hook. A legacy run may carry only its
spawner's name (`spawnerName`), and a run not started by a gadget has no gadget id.
`listChats()` pages by kind and by spawner off the chatMeta `byListing` index, and
`listAgentSpawners()` lists each spawner with every gadget bound to it, leaving out bindings
still provisional to any chat but the one asked about.

## Agent harnesses

A turn runs in one of `AGENT_HARNESSES`, picked per message (`ChatMessageOptions.harness`) among
the ones the admin offers (`AdminConfig.agentHarnesses`; Pi is always offered). The harness is
resolved with the model in `getChatContext` and kept on the turn's `ActiveAgentRecord`, so a
resumed turn, including one resumed after a decision, stays on it. Turns gadgets start run on Pi.

`runAgent` takes the loop to run: pi-agent-core's `runAgentLoopContinue`, or `openCodeLoop`
(`src/opencode-loop.ts`), which stands in for it with the same events, so persistence, streaming,
step commits and tracing don't know which harness ran. OpenCode runs in the `OpenCodeHarness`
Durable Object, one per chat, wiped around each pass, which is in a Worker of its own,
`packages/opencode-harness`, bound here as `OPENCODE_HARNESS`: OpenCode is most of what a bundle
holding it holds, and this Worker's isolates would each keep it in memory. The backend takes the
harness's types from it (`@gadgets/opencode-harness/contract`, `OpenCodeTurn` implements its
`HarnessTurn`) with `import type` only, so none of OpenCode reaches this bundle. OpenCode decides
when to ask the model again and when to run the tools the model called; the kernel answers its
every model request from its own transcript through the turn's `streamFn` (so routing, billing and
caching are Pi's), and runs each step's tool calls in the model's order with pi's `runToolCall`.
Test it in `packages/integration-tests` (`workshop-opencode-harness.test.ts`, whose harness boots
the Worker with `opencodeHarness: true`).

## The agent's image tool

A turn whose user has an enabled image model (`ChatAiModel.imageModel`, resolved with the chat's
model in `getChatContext`, and checked again before every image by `imageBindingConfig()`) offers
the agent `generateImage`, which draws with that model and saves
the picture as a file in a worktree, for the answer to show by its `worktree://` URL. It is the one
tool besides `executeCode` whose file change replay does not re-run, since every image is billed:
its result is recorded on the tool call, its file arrives with the step's "changes" message, and
the file tools after it in the same step refuse to run (`assertNoExecutedChanges` in `agent.ts`).
Agents that gadgets spawn do not get it, nor does a turn a gadget's callback starts.

## Auto-provisioned gatekeepers

A gatekeeper may declare `VendorDescription.autoProvisionsAccount`: it can mint a connected account
with no OAuth flow (via `GatekeeperVendor.createAccount()`, which takes no user identity). For such
gatekeepers the deployment admin picks a per-vendor mode in the admin Gatekeepers panel —
**disabled** / **optional** / **enabled** (default **optional**) — resolved in
`provisioning-policy.ts`: `enabled` auto-provisions the account for every user (forced, and hidden
from the Connectors list), `optional` lets each user opt in from the Connectors page or during
onboarding (where each starts switched on and is provisioned when the user finishes), and `disabled`
offers it to no one (existing accounts go dormant). The Workshop persists the account in the user DO
like any connected account (the account capability — not an asserted identity — is the authority
thereafter).

The **account** (a `GatekeeperUser`) declares in its `AccountDescription` whether it provides an
agent **singleton** (`singleton: { tsType }`) and/or a **management UI** (`providesUi`). The two are
orthogonal — an account can declare either, both, or neither.

- The Workshop auto-provides the singleton to the owner's workspaces as an
  **ambient gatekeeper record**, folded into each chat's env as a **named chat binding** (named by
  the gatekeeper's `suggestedBindingName`; see `prepareChatBindings` in overseer.ts) that the agent reads in
  `executeCode` (`getSession`/`getAgentCatalog`), each read recorded as an observation. It is not
  bound to any gadget by default — most gadgets never call it programmatically — but the agent may
  wire it into a gadget's binding list with `setGadgetBinding` when the gadget's persistent code
  needs it.
- The UI is hosted at `/gatekeepers/$appId` (the gatekeeper's vendor id, e.g.
  `/gatekeepers/context`) via `startAppUi({ isAdmin })`. Anything after that prefix is the app's
  own path, so apps can be deep-linked: the Workshop owns the URL and syncs it with the iframe over
  `GatekeeperAppNavigation` (`@gadgets/workshop-shared/gatekeeper-app`); the Context Library uses
  `/collections/<id>` and `/collections/<id>/files/<path>`.

## Admin settings

Deployment admin settings (the `/admin` panel) follow a few conventions worth knowing when extending
them:

- `src/storage-schema/admin-settings-storage.ts` defines `AdminConfig` (its helpers live in
  `src/admin-config.ts`) — the deployment's "soft" customizations: agent instructions,
  banners/theme, and which gatekeeper connectors/resources are offered (plus the three-state mode for
  auto-provisioning gatekeepers above). Connectors/resources default to enabled and the admin UI
  opts them *out*; auto-provisioning gatekeepers default to *optional*.
- **Authentication/authorization config (sign-in providers via `AUTH_GATEKEEPERS`, password login
  via `DISABLE_PASSWORD_AUTH`) is deliberately NOT in `AdminConfig`** — it stays env-var driven
  (`auth/config.ts`) so it can't be changed by a compromised admin session.
- The `AdminSettings` durable object owns the authoritative `AdminConfig` and mirrors it to a single
  reserved KV key (`.adminConfig`, see `isReservedBlueprintKey()`), so hot-path code (connect/agent)
  reads it with one cheap KV get via `readAdminConfig(env)`. The DO is the only writer
  (`updateAdminConfig(patch, actor)` and the other mutators, all through `#mutateAdminConfig()`).
- Admin operations are exposed as an `AdminApi` capability obtained via
  `AuthenticatedApi.getAdminApi()` (returns null for non-admins). The admin check
  (`isDeploymentAdmin()` in `src/auth/config.ts`) runs once when the capability is minted, so the
  individual methods don't re-check, except for the feedback report methods, which re-check
  `isDeploymentAdmin()` on every call, and for inspection: `inspectWorkspace()`, `inspectUser()`,
  the `openForAdmin()` of the Overseer and of the user object, and every `AdminWorkspaceView` and
  `AdminUserView` call re-check `isDeploymentAdmin()` and the view's expiry, and record each call
  before anything it read leaves the server (`src/admin-view.ts`). `signOutUser()` and
  `setUserBlocked()` re-check too, and the account's own object records each before acting on it
  (`UserDurableObject.controlForAdmin()`).
- The admin connection (`src/admin-gatekeeper.ts`) wraps each read of `AdminBinding` and the two
  views by hand, so a method added to them needs its wrapper and observation there; its write and
  feedback report writes are actions (`src/admin-gatekeeper-actions.ts`), and its watcher of
  feedback reports is the store's hook, delivered by `AdminReportHookController`. It is turned off
  under `ADMIN_CONNECTION_ID` in `disabledGatekeepers` (`adminConnectionEnabled()`).
- Every `AdminApi` setter, except those that write to a feedback report, is recorded in the
  deployment-wide audit log before it takes effect: each
  `AdminSettings` mutator takes a trailing `AdminSettingActor` and writes through
  `#mutateAdminConfig()`, which records the diff before storing it (the site logo and featured
  blueprints, which live outside `AdminConfig`, record explicitly first). A change whose record
  cannot be written is refused.
- The admin access bounds, `ADMIN_WORKSPACE_ACCESS_MAX` and `ADMIN_AUDIT_RETENTION_MIN_DAYS`, are
  env vars beside `ADMINS`, parsed in `src/admin-access.ts`, so that a compromised admin session
  cannot widen them. The cap fails closed (any value that is not a level is `off`), and an invalid
  floor falls back to 90 days. Admins choose a level and a retention within them;
  `adminAccessPolicy()` holds the choice inside them wherever it is enforced.
- Admin investigation rests on the `AdminAuditDurableObject` (`src/admin-audit.ts`, the
  deployment-wide audit log) and the `UserDirectoryDurableObject` (`src/user-directory.ts`), which
  lists users and workspaces for admins as well as serving user search, fed lazily by user DOs and
  Overseers. See [docs/admin-access.md](../../docs/admin-access.md).
- The admin activity report's counts live in a deployment-wide Durable Object of their own,
  `AdminActivityDurableObject` (`src/admin-activity.ts`), which `recordAnalytics()`
  (`src/analytics.ts`) sends a count for every product analytics event; the directory only names
  the people it ranks (`usersOfAccounts()`). To count a new event, map it in `toActivityCount()`
  (its test fails to type-check until you do); a new kind of activity is added to
  `ADMIN_ACTIVITY_KINDS` in the shared API, which is the closed list the store checks when it
  writes. Never add a separate call site for the report, and never await the count.
  `toActivityCount()` leaves out a `workpiece_created` output id shaped as a blueprint's
  (`isRandomBlueprintId()`), since a blueprint's id is a link to its code, and `output_id` is not
  sent to Pipelines at all: keep both so for any new use of it.
- `user.ts:#assertResourceEnabled()` is the single core chokepoint where disabled
  gatekeepers/resources are enforced before a capability is minted. Both mints call it:
  `getGatekeeperClassFor()` (gadget/agent code can't reach it directly) and
  `createResourceGatekeeper()` (reached only through the agent's `createExternalResource` tool).
  `saveFile()` mints nothing but writes to the vendor directly, so it calls it too.
- In AI Gateway mode the deployment's models are admin settings too (`AdminConfig.modelModes`,
  `addedModels`, `modelSettings`, `addedProviders`, `providerOrder`, `modelOrder`,
  `userModelsEnabled`). `GatewayModels` in
  `ai-gateway.ts` is the only place that merges them with `SUGGESTED_MODELS`, and *disabled* is
  enforced where a model is about to run: `user.ts:getChatContext()` and
  `LanguageModelGatekeeper.startSession()`. The Auto Router model's pool (`modelSettings[id]
  .allowedModels`, or else the enabled providers) is built there too; a model binding takes the
  current pool at each session start, not the one it was minted with.

For private read horizons, source-to-user fanout and notification recovery, read
[the unread-state design](../../docs/user-unread-state.md). All unread-related data flows from
Workspace DO to User DO: individual read commands use an authorized open workspace session;
bulk read actions and unread queries use only local User DO state. Never add a User DO callback
to the workspace for unread state or metadata. The workspace checks observer admission locally
before fanout, without re-enrolling observers or calling verifiers per message; a collaborator
behind on what fanout publishes is caught up first (see "Background reads" in
`docs/observers.md` §10).
