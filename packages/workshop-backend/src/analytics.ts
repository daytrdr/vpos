import { recordActivity, type ActivityMetricInput } from "@gadgets/observability/metrics";
import type { AdminActivityKind } from "@gadgets/workshop-shared/api";
import { isRandomBlueprintId } from "./blueprint-archive.js";
import { createWorkshopLogger } from "./observability";
import type { ActivityCount } from "./user-directory.js";

const logger = createWorkshopLogger("workshop.analytics");

export type ProductAnalyticsConnectionType = "gatekeeper" | "ai_model" | "agent_spawner";

// The record written to Pipelines stream. Each event is also recorded as an `activity/v1` metric
// (see toActivityMetric), and counted toward the admin activity report in the user directory (see
// toActivityCount).
//
// Events:
// - account_created: an account was created.
// - user_authenticated: a user authenticated.
// - gadget_created/opened/deleted: workspace lifecycle and open events ("gadget" here means the
//   workspace; `gadget_id` is its id).
// - gadget_interaction: chat, UI connection, and code merge interactions. A chat started with a
//   message records chat_started and then chat_message_sent for that message.
// - workpiece_created: a gadget workpiece became a permanent member of a workspace, whether
//   created directly, instantiated from a blueprint, or promoted by merging a chat's changes.
// - workpiece_proposed: a chat created a gadget workpiece that stays provisional to it until its
//   changes are merged (then workpiece_created follows).
// - connection_created/removed: gatekeeper, AI model, or agent spawner connections changed.
// - blueprint_created/imported: blueprint lifecycle events.
//
// Per-event shapes defined in ProductAnalyticsGadgetInput and ProductAnalyticsInput.

export type ProductAnalyticsRecord = {
  event_id: string;
  event_ts: string;
  event_name: string;
  user_id?: string;
  gadget_id?: string;
  properties: Record<string, unknown>;
};

/** Events about a specific gadget. */
export type ProductAnalyticsGadgetInput =
  | {
      event_name: "gadget_created";
      user_id: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
      /** Whether the gadget was created from empty chat, via blueprint, or by external message. */
      source: "blank" | "blueprint" | "external_message";
      blueprint_id?: string;
    }
  | {
      event_name: "gadget_opened";
      user_id: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
      /** Whether the gadget was opened with share link or not. */
      source: "direct" | "share_key";
    }
  | {
      event_name: "gadget_deleted";
      user_id: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
    }
  | {
      event_name: "gadget_interaction";
      user_id: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
      /** Gadget-local id of the chat thread. */
      chat_id?: number;
      interaction_type: "gadget_ui_connected" | "chat_started" | "chat_message_sent" | "code_merged";
    }
  | {
      event_name: "connection_created";
      user_id: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
      /** Gadget-local id of the connection. */
      gatekeeper_id: number;
      /** What type of connection was created: gatekeeper, model, agent. */
      connection_type: ProductAnalyticsConnectionType;
      vendor_id?: string;
    }
  | {
      event_name: "connection_removed";
      user_id: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
      gatekeeper_id: number;
      connection_type?: ProductAnalyticsConnectionType;
      vendor_id?: string;
    }
  | {
      event_name: "blueprint_created";
      user_id: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
      blueprint_id: string;
    }
  | {
      event_name: "workpiece_created";
      user_id: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
      workpiece_id: number;
      /** Whether it was created directly, from a blueprint, or by merging a chat's changes. */
      source: "direct" | "blueprint" | "chat";
      /** The output format the gadget produces (BlueprintOutput.id), if it declares one.
       * recordAnalytics() drops one shaped like a blueprint's id (isRandomBlueprintId()). */
      output_id?: string;
    }
  | {
      event_name: "workpiece_proposed";
      user_id?: string;
      gadget_id?: string;
      gadget_owner_user_id?: string;
      workpiece_id: number;
    };

export type ProductAnalyticsInput =
  | {
      event_name: "account_created";
      user_id: string;
      source: "password" | "cf_access" | "gatekeeper";
    }
  | {
      event_name: "user_authenticated";
      user_id: string;
      source: "password" | "cf_access" | "gatekeeper" | "session_token";
    }
  | {
      event_name: "blueprint_imported";
      user_id: string;
      blueprint_id: string;
    }
  | ProductAnalyticsGadgetInput;

export function recordAnalytics(
    ctx: ExecutionContext | DurableObjectState,
    env: Cloudflare.Env,
    event: ProductAnalyticsInput): void {
  // A format its blueprint does not declare is grouped under the blueprint's id
  // (defaultOutputFormatId()), which is a link to the blueprint's code: no sink below receives
  // it, so such a gadget is counted with no format.
  if (event.event_name === "workpiece_created" && event.output_id !== undefined &&
      isRandomBlueprintId(event.output_id)) {
    let { output_id: _, ...rest } = event;
    event = rest;
  }
  sendProductAnalytics(ctx, env, event);
  recordActivity(toActivityMetric(event));
  countActivity(ctx, event);
}

// Counts the event toward the admin activity report, in the deployment-wide user directory. Like
// the sends above, it is best-effort: the call is not awaited (the runtime is asked to wait for
// it), and a failure is logged with the event's name alone and dropped, so that counting never
// fails, delays or reorders what it counts.
function countActivity(ctx: ExecutionContext | DurableObjectState, event: ProductAnalyticsInput)
    : void {
  try {
    let count = toActivityCount(event, new Date());
    if (!count) return;
    ctx.waitUntil(ctx.exports.UserDirectoryDurableObject.getByName("").countActivity(count)
        .catch((error: unknown) => {
          logger.warn("activity count failed", {
            event: "analytics.activity.count.failed", eventName: event.event_name, error,
          });
        }));
  } catch (error) {
    logger.warn("activity count failed", {
      event: "analytics.activity.count.failed", eventName: event.event_name, error,
    });
  }
}

/**
 * What a product analytics event counts toward the admin activity report (see
 * AdminApi.getActivityReport()), dated `at`, or null when it counts nothing: a proposal, which is
 * counted when it is accepted, and an event that names no user.
 */
export function toActivityCount(event: ProductAnalyticsInput, at: Date): ActivityCount | null {
  let kind = activityKind(event);
  if (kind === null || event.user_id === undefined) return null;
  let count: ActivityCount = { account: event.user_id, kind, at };
  if (event.event_name === "workpiece_created" && event.output_id !== undefined) {
    count.output = event.output_id;
  }
  return count;
}

const INTERACTION_KINDS: Record<
    Extract<ProductAnalyticsInput, { event_name: "gadget_interaction" }>["interaction_type"],
    AdminActivityKind> = {
  chat_started: "chatStarted",
  chat_message_sent: "messageSent",
  code_merged: "changesMerged",
  gadget_ui_connected: "gadgetUiOpened",
};

function activityKind(event: ProductAnalyticsInput): AdminActivityKind | null {
  switch (event.event_name) {
    case "account_created": return "accountCreated";
    case "user_authenticated":
      // Authenticating with a stored session, or through Cloudflare Access (which signs a person in
      // on every connection), is a visit rather than a sign-in: one per authentication, which a
      // client normally makes once per connection.
      return event.source === "session_token" || event.source === "cf_access"
          ? "session" : "signIn";
    case "blueprint_imported": return "blueprintImported";
    case "gadget_created": return "workspaceCreated";
    case "gadget_opened": return "workspaceOpened";
    case "gadget_deleted": return "workspaceDeleted";
    case "gadget_interaction": return INTERACTION_KINDS[event.interaction_type];
    case "connection_created": return "connectionCreated";
    case "connection_removed": return "connectionRemoved";
    case "blueprint_created": return "blueprintPublished";
    case "workpiece_created": return "gadgetCreated";
    case "workpiece_proposed": return null;
  }
}

function sendProductAnalytics(
    ctx: ExecutionContext | DurableObjectState,
    env: Cloudflare.Env,
    event: ProductAnalyticsInput): void {
  try {
    if (!env.PRODUCT_ANALYTICS) {
      return;
    }

    // Pull the common fields up to columns; everything else becomes properties.
    let { event_name, user_id, gadget_id, ...properties } =
        event as ProductAnalyticsInput & { user_id?: string; gadget_id?: string };

    let record: ProductAnalyticsRecord = {
      event_id: crypto.randomUUID(),
      event_ts: new Date().toISOString(),
      event_name,
      user_id,
      gadget_id,
      properties,
    };

    let send = env.PRODUCT_ANALYTICS.send([record]).catch(err => {
      logger.warn("analytics send failed", {
        event: "analytics.send.failed", eventName: event_name, error: err,
      });
    });

    ctx.waitUntil(send);
  } catch (err) {
    logger.warn("analytics record failed", {
      event: "analytics.record.failed", eventName: event.event_name, error: err,
    });
  }
}

/** Maps a product analytics event to its `activity/v1` metric. */
export function toActivityMetric(event: ProductAnalyticsInput): ActivityMetricInput {
  switch (event.event_name) {
    case "account_created":
      return { eventType: "account.created", actorId: event.user_id, detail: event.source };
    case "user_authenticated":
      return { eventType: "user.authenticated", actorId: event.user_id, detail: event.source };
    case "blueprint_imported":
      return { eventType: "blueprint.imported", actorId: event.user_id };
    case "gadget_created":
      return {
        ...workspaceIds(event),
        // Whoever creates a workspace owns it, including callers that don't say so.
        ownerId: event.gadget_owner_user_id ?? event.user_id,
        eventType: "workspace.created",
        detail: event.source,
      };
    case "gadget_opened":
      return { ...workspaceIds(event), eventType: "workspace.opened", detail: event.source };
    case "gadget_deleted":
      return { ...workspaceIds(event), eventType: "workspace.deleted" };
    case "gadget_interaction":
      return {
        ...workspaceIds(event), eventType: "workspace.interaction", detail: event.interaction_type,
      };
    case "connection_created":
      return {
        ...workspaceIds(event), eventType: "connection.created", detail: event.connection_type,
      };
    case "connection_removed":
      return {
        ...workspaceIds(event), eventType: "connection.removed", detail: event.connection_type,
      };
    case "blueprint_created":
      return { ...workspaceIds(event), eventType: "blueprint.created" };
    case "workpiece_created":
      return {
        ...workspaceIds(event),
        eventType: "gadget.created",
        detail: event.source,
        gadgetId: event.workpiece_id,
      };
    case "workpiece_proposed":
      return { ...workspaceIds(event), eventType: "gadget.proposed", gadgetId: event.workpiece_id };
  }
}

function workspaceIds(
    event: { user_id?: string; gadget_id?: string; gadget_owner_user_id?: string })
    : Pick<ActivityMetricInput, "actorId" | "ownerId" | "workspaceId"> {
  return {
    actorId: event.user_id,
    ownerId: event.gadget_owner_user_id,
    workspaceId: event.gadget_id,
  };
}
