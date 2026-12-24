/**
 * HTTP endpoints for backend-managed coding-agent connections, global/per-agent
 * permissions, revocation, and filterable/exportable activity history (Issue #3).
 */

import {
  AGENT_ACTIVITY_OUTCOMES,
  AGENT_PERMISSION_SCOPES,
  type AgentActivityFilter,
  type AgentActivityOutcome,
  type AgentAuthMethod,
  type AgentPermissionPatch,
  isValidAgentId,
  KNOWN_AGENTS,
} from "../../shared/agents";
import { EDITOR_CLIENT } from "../../shared/who_acted";
import { setConnectionPermissionOverride, updateGlobalPermissions } from "../agents/permissions";
import {
  assertAgentCredentialKeyConfigured,
  createAgentLifecycleService,
  humanIdOf,
  resolveHumanCeiling,
} from "../agents/runtime";
import {
  exportAgentActivityCsv,
  exportAgentActivityJson,
  findAgentConnectionById,
  listAgentConnections,
  queryAgentActivity,
  readGlobalAgentPermissions,
} from "../db/agents";
import { optBoolean, optString, readJsonObject } from "../lib/body";
import { badRequest, forbidden, json, notFound } from "../lib/errors";
import { unwrap } from "../lib/unwrap";
import { param, type RequestContext } from "../router";

const VALID_CONNECT_AUTH_METHODS: readonly AgentAuthMethod[] = ["app_token", "dev_token"];

/**
 * Reject both bound agent credentials and human/dev sessions identifying as a non-editor
 * client so agents cannot view or alter agent connections, credentials, or permissions.
 */
function assertHumanManagementSession(c: RequestContext): {
  humanId: string;
  humanEmail: string | null;
} {
  if (c.agentConnection) {
    throw forbidden(
      "Connected agents cannot inspect or modify agent connections, credentials, or permissions.",
    );
  }
  const principal = unwrap(c.principal, "principal");
  if (principal.kind !== "human") {
    throw forbidden("Only a signed-in human publisher can manage coding-agent connections.");
  }
  if (principal.client !== undefined && principal.client !== EDITOR_CLIENT) {
    throw forbidden(
      `Client "${principal.client}" cannot inspect or modify agent connections, credentials, or permissions.`,
    );
  }
  const humanId = humanIdOf(principal, c.agentConnection);
  return { humanId, humanEmail: principal.email ?? null };
}

function parsePermissionPatch(body: Record<string, unknown>): AgentPermissionPatch {
  const patch: AgentPermissionPatch = {};
  for (const scope of AGENT_PERMISSION_SCOPES) {
    const val = optBoolean(body, scope);
    if (val !== undefined) {
      patch[scope] = val;
    }
  }
  return patch;
}

function parseOptionalEpoch(value: string | null, name: string): number | undefined {
  if (value === null || value === "") {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw badRequest(`${name} must be a non-negative epoch timestamp`, { field: name });
  }
  return Math.floor(parsed);
}

function parseActivityFilter(url: URL): AgentActivityFilter {
  const agentId = url.searchParams.get("agent_id");
  if (agentId !== null && agentId !== "" && !isValidAgentId(agentId)) {
    throw badRequest("Invalid agent_id filter", { field: "agent_id" });
  }
  const action = url.searchParams.get("action");
  const outcome = url.searchParams.get("outcome");
  if (
    outcome !== null &&
    outcome !== "" &&
    !(AGENT_ACTIVITY_OUTCOMES as readonly string[]).includes(outcome)
  ) {
    throw badRequest("Invalid outcome filter", { field: "outcome" });
  }
  const fromAt = parseOptionalEpoch(url.searchParams.get("from_at"), "from_at");
  const toAt = parseOptionalEpoch(url.searchParams.get("to_at"), "to_at");
  const limitRaw = parseOptionalEpoch(url.searchParams.get("limit"), "limit");
  const offsetRaw = parseOptionalEpoch(url.searchParams.get("offset"), "offset");

  return {
    ...(agentId ? { agent_id: agentId } : {}),
    ...(action ? { action } : {}),
    ...(outcome ? { outcome: outcome as AgentActivityOutcome } : {}),
    ...(fromAt !== undefined ? { from_at: fromAt } : {}),
    ...(toAt !== undefined ? { to_at: toAt } : {}),
    ...(limitRaw !== undefined ? { limit: limitRaw } : {}),
    ...(offsetRaw !== undefined ? { offset: offsetRaw } : {}),
  };
}

/** `GET /api/agents`: list known agents, active connections, and global defaults. */
export async function list(c: RequestContext): Promise<Response> {
  const { humanId } = assertHumanManagementSession(c);
  const humanCeiling = await resolveHumanCeiling(humanId);
  const [globalPermissions, connections] = await Promise.all([
    readGlobalAgentPermissions(c.env.DB, humanId),
    listAgentConnections(c.env.DB, humanId, { includeRevoked: false, humanCeiling }),
  ]);
  return json(
    {
      human_id: humanId,
      agents: KNOWN_AGENTS,
      global_permissions: globalPermissions,
      connections,
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

/** `POST /api/agents`: connect an agent and mint its backend-managed credential. */
export async function connect(c: RequestContext): Promise<Response> {
  const { humanId, humanEmail } = assertHumanManagementSession(c);
  const body = await readJsonObject(c);
  const agentId = optString(body, "agent_id")?.trim();
  if (!agentId || !isValidAgentId(agentId)) {
    throw badRequest(
      "agent_id must be a valid non-editor client identifier (for example: codex, cursor, opencode, claude).",
      { field: "agent_id" },
    );
  }
  const authMethodRaw = optString(body, "auth_method") ?? "app_token";
  if (!(VALID_CONNECT_AUTH_METHODS as readonly string[]).includes(authMethodRaw)) {
    throw badRequest(
      `auth_method must be one of: ${VALID_CONNECT_AUTH_METHODS.join(", ")}. Guided OAuth sessions connect directly through the client’s OAuth flow.`,
      { field: "auth_method" },
    );
  }
  const authMethod = authMethodRaw as AgentAuthMethod;
  if (authMethod === "dev_token" && !c.config.devAuthSecret) {
    throw badRequest("dev_token connections are available only in local development.", {
      field: "auth_method",
    });
  }
  assertAgentCredentialKeyConfigured(c.env);
  const displayName = optString(body, "display_name")?.trim() || undefined;
  const rotateIfExists = optBoolean(body, "rotate_if_exists") ?? false;

  const result = await createAgentLifecycleService(c.env, c.config).connect({
    humanId,
    humanEmail,
    agentId,
    authMethod,
    displayName,
    rotateIfExists,
  });

  return json(
    {
      connection: result.connection,
      secret: result.presentedSecret,
      rotated: result.rotated,
    },
    result.rotated ? 200 : 201,
    { "Cache-Control": "no-store" },
  );
}

/** `POST /api/agents/:id/rotate`: rotate the credential on an existing connection. */
export async function rotate(c: RequestContext): Promise<Response> {
  const { humanId, humanEmail } = assertHumanManagementSession(c);
  assertAgentCredentialKeyConfigured(c.env);
  const connectionId = param(c, "id");
  const existing = await findAgentConnectionById(c.env.DB, connectionId);
  if (!existing || existing.human_id !== humanId || existing.status === "revoked") {
    throw notFound("agent connection");
  }
  const result = await createAgentLifecycleService(c.env, c.config).connect({
    humanId,
    humanEmail,
    agentId: existing.agent_id,
    authMethod: existing.auth_method,
    displayName: existing.display_name,
    rotateIfExists: true,
  });
  return json(
    {
      connection: result.connection,
      secret: result.presentedSecret,
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

/** `DELETE /api/agents/:id`: immediately disconnect and revoke an agent connection. */
export async function disconnect(c: RequestContext): Promise<Response> {
  const { humanId } = assertHumanManagementSession(c);
  const connectionId = param(c, "id");
  const removed = await createAgentLifecycleService(c.env, c.config).disconnect({
    humanId,
    connectionId,
  });
  if (!removed) {
    throw notFound("agent connection");
  }
  return json({ ok: true, connection_id: connectionId }, 200, { "Cache-Control": "no-store" });
}

/** `POST /api/agents/revoke-all`: security revocation for every active agent of this account. */
export async function revokeAll(c: RequestContext): Promise<Response> {
  const { humanId } = assertHumanManagementSession(c);
  const result = await createAgentLifecycleService(c.env, c.config).handleAccountLifecycleEvent({
    humanId,
    event: "security_revocation",
  });
  return json({ revoked_count: result.revokedCount }, 200, { "Cache-Control": "no-store" });
}

/** `PUT /api/agents/permissions/global`: update global default permissions cleanly. */
export async function saveGlobalPermissions(c: RequestContext): Promise<Response> {
  const { humanId } = assertHumanManagementSession(c);
  const body = await readJsonObject(c);
  const patch = parsePermissionPatch(body);
  if (Object.keys(patch).length === 0) {
    throw badRequest("Provide at least one boolean permission scope to update.");
  }
  const globalPermissions = await updateGlobalPermissions(c.env.DB, {
    humanId,
    updatedByHumanId: humanId,
    patch,
  });
  return json({ global_permissions: globalPermissions }, 200, { "Cache-Control": "no-store" });
}

/** `PUT /api/agents/:id/permissions`: set or clear a per-connection override. */
export async function saveConnectionPermissions(c: RequestContext): Promise<Response> {
  const { humanId } = assertHumanManagementSession(c);
  const connectionId = param(c, "id");
  const existing = await findAgentConnectionById(c.env.DB, connectionId);
  if (!existing || existing.human_id !== humanId || existing.status === "revoked") {
    throw notFound("agent connection");
  }
  const body = await readJsonObject(c);
  const inherit = optBoolean(body, "inherit") ?? false;
  const patch = parsePermissionPatch(body);
  if (!inherit && Object.keys(patch).length === 0) {
    throw badRequest("Provide permission overrides or set inherit: true.");
  }
  const humanCeiling = await resolveHumanCeiling(humanId);
  const permissions = await setConnectionPermissionOverride(c.env.DB, {
    humanId,
    connectionId,
    updatedByHumanId: humanId,
    override: inherit ? null : patch,
    humanCeiling,
  });
  return json({ connection_id: connectionId, permissions }, 200, { "Cache-Control": "no-store" });
}

/** `GET /api/agents/activity`: filterable recent agent activity log. */
export async function activity(c: RequestContext): Promise<Response> {
  const { humanId } = assertHumanManagementSession(c);
  const filter = parseActivityFilter(c.url);
  const entries = await queryAgentActivity(c.env.DB, humanId, filter);
  return json({ activity: entries, filter }, 200, { "Cache-Control": "no-store" });
}

/** `GET /api/agents/activity/export`: bulk export filtered activity history as CSV or JSON. */
export async function exportActivity(c: RequestContext): Promise<Response> {
  const { humanId } = assertHumanManagementSession(c);
  const format = c.url.searchParams.get("format") ?? "csv";
  if (format !== "csv" && format !== "json") {
    throw badRequest("format must be csv or json", { field: "format" });
  }
  const filter = parseActivityFilter(c.url);
  if (format === "json") {
    const body = await exportAgentActivityJson(c.env.DB, humanId, filter);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="agent-activity.json"',
      },
    });
  }
  const csv = await exportAgentActivityCsv(c.env.DB, humanId, filter);
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="agent-activity.csv"',
    },
  });
}
