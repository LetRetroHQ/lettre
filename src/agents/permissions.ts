/**
 * Server-side permission resolution, MCP tool scope mapping, and non-fatal
 * denial enforcement for provider-neutral agent integrations (Issue #3).
 */

import {
  type AgentPermissionPatch,
  type AgentPermissionScope,
  type AgentPermissions,
  type EffectiveAgentPermissions,
  FULL_HUMAN_PERMISSIONS,
  resolveEffectiveAgentPermissions,
} from "../../shared/agents";
import {
  findAgentConnectionById,
  readAgentOverride,
  readGlobalAgentPermissions,
  recordAgentActivity,
  saveAgentOverride,
  saveGlobalAgentPermissions,
} from "../db/agents";
import { forbidden, notFound } from "../lib/errors";
import { log } from "../lib/log";

/**
 * Enforcement classification for every admin route (`src/app.ts`) when called with a
 * bound coding-agent credential (`c.agentConnection`). Routes not mapped or marked
 * `dashboard_only` fail closed for agent tokens.
 */
export type AgentRouteScope = AgentPermissionScope | "dashboard_only" | "mcp_transport";

export const ADMIN_ROUTE_AGENT_SCOPES: Readonly<Record<string, AgentRouteScope>> = {
  // System, docs, reference, MCP transport
  "GET /api/whoami": "read",
  "GET /api/version": "read",
  "GET /api/docs": "read",
  "GET /api/docs/:name.md": "read",
  "GET /api/reference": "read",
  "GET /api/reference.md": "read",
  "GET /api/reference/:resource.md": "read",
  "GET /api/openapi.json": "read",
  "POST /api/mcp": "mcp_transport",
  "GET /api/mcp": "mcp_transport",
  // Settings, provider, reader previews, agent control plane
  "GET /api/settings/email": "read",
  "PUT /api/settings/email": "dashboard_only",
  "GET /api/settings": "read",
  "GET /api/provider": "read",
  "PUT /api/settings": "settings_template",
  "POST /api/settings/logo": "dashboard_only",
  "DELETE /api/settings/logo": "dashboard_only",
  "POST /api/settings/template/test": "settings_template",
  "POST /api/settings/notifications/test": "settings_template",
  "GET /api/reader-pages/:journey/:state": "read",
  "GET /api/agents": "dashboard_only",
  "GET /api/agents/activity": "dashboard_only",
  "GET /api/agents/activity/export": "dashboard_only",
  "PUT /api/agents/permissions/global": "dashboard_only",
  "POST /api/agents/revoke-all": "dashboard_only",
  "POST /api/agents": "dashboard_only",
  "POST /api/agents/:id/rotate": "dashboard_only",
  "PUT /api/agents/:id/permissions": "dashboard_only",
  "DELETE /api/agents/:id": "dashboard_only",
  // Posts, drafts, media
  "POST /api/posts": "draft_write",
  "GET /api/posts": "read",
  "GET /api/posts/:id": "read",
  "PUT /api/posts/:id": "draft_write",
  "DELETE /api/posts/:id": "draft_write",
  "PUT /api/posts/:id/settings": "draft_write",
  "GET /api/posts/:id/revisions": "read",
  "GET /api/posts/:id/revisions/:n": "read",
  "GET /api/media": "read",
  "POST /api/media": "dashboard_only",
  "DELETE /api/media/:assetId": "dashboard_only",
  "POST /api/posts/:id/images/from-library/:assetId": "dashboard_only",
  "POST /api/posts/:id/images": "dashboard_only",
  "GET /api/posts/:id/images": "read",
  "DELETE /api/posts/:id/images/:filename": "dashboard_only",
  "GET /api/posts/:id/preview.json": "read",
  "GET /api/posts/:id/preview": "read",
  "GET /api/posts/:id/web": "read",
  "POST /api/posts/:id/test": "schedule_send",
  // Dev-only admin routes
  "GET /api/dev/outbox": "read",
  "POST /api/dev/seed": "dashboard_only",
  "POST /api/dev/reset": "dashboard_only",
  // Sends
  "POST /api/posts/:id/schedule": "schedule_send",
  "POST /api/posts/:id/send": "schedule_send",
  "GET /api/sends": "read",
  "GET /api/sends/feed": "read",
  "GET /api/sends/:id": "read",
  "GET /api/sends/:id/email": "read",
  "GET /api/sends/:id/deliveries": "read",
  "GET /api/sends/:id/deliveries.csv": "dashboard_only",
  "POST /api/sends/:id/cancel": "schedule_send",
  "POST /api/sends/:id/reschedule": "schedule_send",
  "POST /api/sends/:id/resolve": "schedule_send",
  // Subscribers, imports, suppressions
  "POST /api/subscribers": "subscriber_manage",
  "GET /api/subscribers": "read",
  "GET /api/subscribers/export": "dashboard_only",
  "GET /api/subscribers/:id": "read",
  "GET /api/subscribers/:id/deliveries": "read",
  "POST /api/subscribers/:id/unsubscribe": "subscriber_manage",
  "POST /api/subscribers/:id/erase": "dashboard_only",
  "GET /api/imports/format": "read",
  "GET /api/imports/template.csv": "dashboard_only",
  "GET /api/imports/template.txt": "dashboard_only",
  "POST /api/imports/plan": "subscriber_manage",
  "POST /api/imports": "subscriber_manage",
  "GET /api/imports/:id": "read",
  "GET /api/suppressions": "read",
  "POST /api/suppressions": "subscriber_manage",
  "POST /api/suppressions/lift": "subscriber_manage",
};

/** Resolve the agent capability scope for an HTTP route (`method path`), failing closed to `dashboard_only`. */
export function requiredScopeForRoute(method: string, path: string): AgentRouteScope {
  return ADMIN_ROUTE_AGENT_SCOPES[`${method} ${path}`] ?? "dashboard_only";
}

/**
 * Capability scope required by every registered MCP tool (`TOOL_DEFS` +
 * `lettre_api_read` in `src/mcp/tools.ts`).
 */
export const MCP_TOOL_PERMISSIONS: Readonly<Record<string, AgentPermissionScope>> = {
  // read
  search_posts: "read",
  get_post: "read",
  preview_post: "read",
  list_sends: "read",
  get_send: "read",
  search_subscribers: "read",
  get_subscriber: "read",
  get_publication: "read",
  lettre_api_read: "read",
  // draft_write
  save_draft: "draft_write",
  change_post_settings: "draft_write",
  delete_draft: "draft_write",
  // schedule_send
  send_test: "schedule_send",
  schedule_send: "schedule_send",
  reschedule_send: "schedule_send",
  cancel_send: "schedule_send",
  resolve_send: "schedule_send",
  // subscriber_manage
  import_subscribers: "subscriber_manage",
  add_subscriber: "subscriber_manage",
  unsubscribe_subscriber: "subscriber_manage",
  block_address: "subscriber_manage",
  lift_suppression: "subscriber_manage",
  // settings_template
  update_settings: "settings_template",
  update_template: "settings_template",
  send_template_test: "settings_template",
  test_notifications: "settings_template",
};

/**
 * Centralized confirmation requirements preserved for agent actions.
 * Actual refusal enforcement remains in the canonical route handlers
 * (`src/routes/imports.ts`, `src/routes/sends.ts`, `src/routes/settings.ts`).
 */
export type AgentConfirmationRule =
  | "sends_acknowledgement_required"
  | "attestation_required"
  | "remake_required";

export const AGENT_ACTION_CONFIRMATION_RULES: Readonly<
  Record<string, readonly AgentConfirmationRule[]>
> = {
  import_subscribers: ["sends_acknowledgement_required", "attestation_required"],
  update_template: ["remake_required"],
};

/** Result of a server-side agent permission check. */
export type AgentPermissionCheckResult =
  | {
      allowed: true;
      scope: AgentPermissionScope;
      permissions: EffectiveAgentPermissions;
    }
  | {
      allowed: false;
      scope: AgentPermissionScope;
      refusalCode: "forbidden";
      message: string;
      permissions: EffectiveAgentPermissions;
    };

/** Look up the capability scope required for an MCP tool name, or null if unknown. */
export function requiredScopeForTool(toolName: string): AgentPermissionScope | null {
  return MCP_TOOL_PERMISSIONS[toolName] ?? null;
}

/** Return centralized confirmation rules associated with a given tool or action name. */
export function confirmationRulesForAction(action: string): readonly AgentConfirmationRule[] {
  return AGENT_ACTION_CONFIRMATION_RULES[action] ?? [];
}

/** Resolve live effective permissions for a single connection from D1 state + human ceiling. */
export async function resolveConnectionPermissions(
  db: D1Database,
  options: {
    humanId: string;
    connectionId: string;
    humanCeiling?: AgentPermissions;
  },
): Promise<EffectiveAgentPermissions> {
  const [globalDefaults, override] = await Promise.all([
    readGlobalAgentPermissions(db, options.humanId),
    readAgentOverride(db, options.connectionId),
  ]);
  return resolveEffectiveAgentPermissions({
    globalDefaults,
    override,
    humanCeiling: options.humanCeiling ?? FULL_HUMAN_PERMISSIONS,
  });
}

/** Update global defaults; all inheriting connections immediately resolve the new values. */
export async function updateGlobalPermissions(
  db: D1Database,
  options: {
    humanId: string;
    updatedByHumanId: string;
    patch: AgentPermissionPatch;
    now?: number;
  },
): Promise<AgentPermissions> {
  return saveGlobalAgentPermissions(db, options);
}

/** Set or clear a per-connection override without disturbing global defaults or other agents. */
export async function setConnectionPermissionOverride(
  db: D1Database,
  options: {
    humanId: string;
    connectionId: string;
    updatedByHumanId: string;
    override: AgentPermissionPatch | null;
    humanCeiling?: AgentPermissions;
    now?: number;
  },
): Promise<EffectiveAgentPermissions> {
  const row = await findAgentConnectionById(db, options.connectionId);
  if (!row || row.human_id !== options.humanId) {
    throw notFound("Agent connection not found");
  }
  await saveAgentOverride(db, {
    connectionId: options.connectionId,
    updatedByHumanId: options.updatedByHumanId,
    override: options.override,
    now: options.now,
  });
  return resolveConnectionPermissions(db, {
    humanId: options.humanId,
    connectionId: options.connectionId,
    humanCeiling: options.humanCeiling,
  });
}

/**
 * Evaluate a requested action server-side against live connection permissions.
 * Denials are non-fatal: they are logged and recorded in `agent_activity` so the
 * caller can return a clear `forbidden` refusal while letting the agent continue
 * performing permitted actions.
 */
export async function checkAgentPermission(
  db: D1Database,
  options: {
    humanId: string;
    connectionId: string;
    agentId: string;
    action: string;
    scope: AgentPermissionScope;
    humanCeiling?: AgentPermissions;
    resource?: string | null;
    targetId?: string | null;
    recordDenial?: boolean;
    now?: number;
  },
): Promise<AgentPermissionCheckResult> {
  const permissions = await resolveConnectionPermissions(db, {
    humanId: options.humanId,
    connectionId: options.connectionId,
    humanCeiling: options.humanCeiling,
  });

  if (permissions.effective[options.scope]) {
    return {
      allowed: true,
      scope: options.scope,
      permissions,
    };
  }

  const ceilingBlocked =
    !permissions.humanCeiling[options.scope] &&
    Boolean(permissions.override?.[options.scope] ?? permissions.globalDefaults[options.scope]);
  const message = ceilingBlocked
    ? `Action "${options.action}" denied: your account does not hold "${options.scope}" permission.`
    : `Action "${options.action}" denied: agent "${options.agentId}" does not have "${options.scope}" permission.`;

  if (options.recordDenial ?? true) {
    await recordAgentActivity(db, {
      at: options.now,
      humanId: options.humanId,
      agentId: options.agentId,
      connectionId: options.connectionId,
      action: options.action,
      resource: options.resource ?? options.scope,
      targetId: options.targetId ?? null,
      outcome: "denied_permission",
      refusalCode: "forbidden",
      summary: message,
    });

    log.warn("agent.permission_denied", {
      human_id: options.humanId,
      agent_id: options.agentId,
      connection_id: options.connectionId,
      action: options.action,
      scope: options.scope,
    });
  }

  return {
    allowed: false,
    scope: options.scope,
    refusalCode: "forbidden",
    message,
    permissions,
  };
}

/** Convenience wrapper that throws `HttpError("forbidden")` when a permission check fails. */
export async function requireAgentPermission(
  db: D1Database,
  options: Parameters<typeof checkAgentPermission>[1],
): Promise<EffectiveAgentPermissions> {
  const result = await checkAgentPermission(db, options);
  if (!result.allowed) {
    throw forbidden(result.message);
  }
  return result.permissions;
}
