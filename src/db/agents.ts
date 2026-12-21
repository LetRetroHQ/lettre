/**
 * D1 queries for provider-neutral agent connections, global/per-agent
 * permission state, and scrubbed agent activity history (Issue #3).
 */

import {
  AGENT_ACTIVITY_OUTCOMES,
  AGENT_PERMISSION_SCOPES,
  type AgentActivityEntry,
  type AgentActivityFilter,
  type AgentActivityOutcome,
  type AgentAuthMethod,
  type AgentConnectionView,
  type AgentPermissionPatch,
  type AgentPermissions,
  type AgentRole,
  type ConnectionStatus,
  DEFAULT_AGENT_PERMISSIONS,
  FULL_HUMAN_PERMISSIONS,
  isValidAgentId,
  mergeAgentPermissions,
  type RevocationReason,
  resolveEffectiveAgentPermissions,
} from "../../shared/agents";
import { badRequest } from "../lib/errors";
import { scrub } from "../lib/log";

/** Raw D1 row shape for `agent_connections`. */
export interface AgentConnectionRow {
  id: string;
  human_id: string;
  human_email: string | null;
  agent_id: string;
  display_name: string;
  role: AgentRole;
  auth_method: AgentAuthMethod;
  status: ConnectionStatus;
  credential_ciphertext: string | null;
  credential_hash: string | null;
  refresh_ciphertext: string | null;
  credential_expires_at: number | null;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
  revoked_reason: RevocationReason | null;
}

/** Input parameters for inserting a new `agent_connections` record. */
export interface InsertAgentConnectionInput {
  id: string;
  humanId: string;
  humanEmail: string | null;
  agentId: string;
  displayName: string;
  role: AgentRole;
  authMethod: AgentAuthMethod;
  status: ConnectionStatus;
  credentialCiphertext: string | null;
  credentialHash: string | null;
  refreshCiphertext: string | null;
  credentialExpiresAt: number | null;
  now?: number;
}

/** Input parameters for recording an audited agent activity entry. */
export interface RecordAgentActivityInput {
  at?: number;
  humanId: string;
  agentId: string;
  connectionId: string | null;
  action: string;
  resource?: string | null;
  targetId?: string | null;
  outcome: AgentActivityOutcome;
  refusalCode?: string | null;
  summary?: string | null;
}

const CONNECTION_COLUMNS = `
  id, human_id, human_email, agent_id, display_name, role, auth_method, status,
  credential_ciphertext, credential_hash, refresh_ciphertext,
  credential_expires_at, last_used_at, created_at, updated_at,
  revoked_at, revoked_reason
`;

const ALIASED_CONNECTION_COLUMNS = `
  c.id, c.human_id, c.human_email, c.agent_id, c.display_name, c.role, c.auth_method, c.status,
  c.credential_ciphertext, c.credential_hash, c.refresh_ciphertext,
  c.credential_expires_at, c.last_used_at, c.created_at, c.updated_at,
  c.revoked_at, c.revoked_reason
`;

function assertValidAgentId(agentId: string): void {
  if (!isValidAgentId(agentId)) {
    throw badRequest(`Invalid agent identifier: ${agentId}`);
  }
}

function parsePermissionPatchJson(raw: string | null | undefined): AgentPermissionPatch | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const patch: AgentPermissionPatch = {};
    const record = parsed as Record<string, unknown>;
    for (const scope of AGENT_PERMISSION_SCOPES) {
      if (typeof record[scope] === "boolean") {
        patch[scope] = record[scope];
      }
    }
    return patch;
  } catch {
    return null;
  }
}

function scrubOptional(value: string | null | undefined): string | null {
  if (value == null) {
    return null;
  }
  return scrub(value);
}

/** Build the public view for a connection row by resolving effective permissions. */
export function buildAgentConnectionView(options: {
  row: AgentConnectionRow;
  globalDefaults: AgentPermissions;
  override: AgentPermissionPatch | null;
  humanCeiling?: AgentPermissions;
}): AgentConnectionView {
  const { row, globalDefaults, override, humanCeiling } = options;
  return {
    id: row.id,
    human_id: row.human_id,
    human_email: row.human_email,
    agent_id: row.agent_id,
    display_name: row.display_name,
    role: row.role,
    auth_method: row.auth_method,
    status: row.status,
    permissions: resolveEffectiveAgentPermissions({
      globalDefaults,
      override,
      humanCeiling: humanCeiling ?? FULL_HUMAN_PERMISSIONS,
    }),
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_used_at: row.last_used_at,
    credential_expires_at: row.credential_expires_at,
    revoked_at: row.revoked_at,
    revoked_reason: row.revoked_reason,
  };
}

/** Read a publisher's global default permissions, falling back to `DEFAULT_AGENT_PERMISSIONS`. */
export async function readGlobalAgentPermissions(
  db: D1Database,
  humanId: string,
): Promise<AgentPermissions> {
  const row = await db
    .prepare("SELECT permissions_json FROM agent_global_permissions WHERE human_id = ?")
    .bind(humanId)
    .first<{ permissions_json: string }>();
  if (!row) {
    return { ...DEFAULT_AGENT_PERMISSIONS };
  }
  return mergeAgentPermissions(
    DEFAULT_AGENT_PERMISSIONS,
    parsePermissionPatchJson(row.permissions_json),
  );
}

/** Whether a publisher has explicitly customized `agent_global_permissions` in D1. */
export async function hasConfiguredGlobalAgentPermissions(
  db: D1Database,
  humanId: string,
): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS configured FROM agent_global_permissions WHERE human_id = ?")
    .bind(humanId)
    .first<{ configured: number }>();
  return row !== null;
}

/** Persist updated global default permissions for a publisher's inheriting agents. */
export async function saveGlobalAgentPermissions(
  db: D1Database,
  options: {
    humanId: string;
    updatedByHumanId: string;
    patch: AgentPermissionPatch;
    now?: number;
  },
): Promise<AgentPermissions> {
  const now = options.now ?? Date.now();
  const current = await readGlobalAgentPermissions(db, options.humanId);
  const next = mergeAgentPermissions(current, options.patch);
  await db
    .prepare(
      `INSERT INTO agent_global_permissions (human_id, permissions_json, updated_at, updated_by_human_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (human_id) DO UPDATE SET
         permissions_json = excluded.permissions_json,
         updated_at = excluded.updated_at,
         updated_by_human_id = excluded.updated_by_human_id`,
    )
    .bind(options.humanId, JSON.stringify(next), now, options.updatedByHumanId)
    .run();
  return next;
}

/** Read the explicit per-connection permission override, or null when inheriting global defaults. */
export async function readAgentOverride(
  db: D1Database,
  connectionId: string,
): Promise<AgentPermissionPatch | null> {
  const row = await db
    .prepare("SELECT overrides_json FROM agent_connection_overrides WHERE connection_id = ?")
    .bind(connectionId)
    .first<{ overrides_json: string }>();
  if (!row) {
    return null;
  }
  return parsePermissionPatchJson(row.overrides_json);
}

/**
 * Set or clear a per-connection permission override.
 * Passing `null` removes the override so the connection inherits global defaults again.
 */
export async function saveAgentOverride(
  db: D1Database,
  options: {
    connectionId: string;
    updatedByHumanId: string;
    override: AgentPermissionPatch | null;
    now?: number;
  },
): Promise<AgentPermissionPatch | null> {
  if (options.override === null) {
    await db
      .prepare("DELETE FROM agent_connection_overrides WHERE connection_id = ?")
      .bind(options.connectionId)
      .run();
    return null;
  }

  const sanitized: AgentPermissionPatch = {};
  for (const scope of AGENT_PERMISSION_SCOPES) {
    const value = options.override[scope];
    if (typeof value === "boolean") {
      sanitized[scope] = value;
    }
  }
  const now = options.now ?? Date.now();
  await db
    .prepare(
      `INSERT INTO agent_connection_overrides (connection_id, overrides_json, updated_at, updated_by_human_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (connection_id) DO UPDATE SET
         overrides_json = excluded.overrides_json,
         updated_at = excluded.updated_at,
         updated_by_human_id = excluded.updated_by_human_id`,
    )
    .bind(options.connectionId, JSON.stringify(sanitized), now, options.updatedByHumanId)
    .run();
  return sanitized;
}

/** Insert a new agent connection row. Enforces non-`editor` agent ID validation. */
export async function insertAgentConnection(
  db: D1Database,
  input: InsertAgentConnectionInput,
): Promise<AgentConnectionRow> {
  assertValidAgentId(input.agentId);
  const now = input.now ?? Date.now();
  await db
    .prepare(
      `INSERT INTO agent_connections (
         id, human_id, human_email, agent_id, display_name, role, auth_method, status,
         credential_ciphertext, credential_hash, refresh_ciphertext,
         credential_expires_at, last_used_at, created_at, updated_at,
         revoked_at, revoked_reason
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL)`,
    )
    .bind(
      input.id,
      input.humanId,
      input.humanEmail,
      input.agentId,
      input.displayName,
      input.role,
      input.authMethod,
      input.status,
      input.credentialCiphertext,
      input.credentialHash,
      input.refreshCiphertext,
      input.credentialExpiresAt,
      now,
      now,
    )
    .run();

  return {
    id: input.id,
    human_id: input.humanId,
    human_email: input.humanEmail,
    agent_id: input.agentId,
    display_name: input.displayName,
    role: input.role,
    auth_method: input.authMethod,
    status: input.status,
    credential_ciphertext: input.credentialCiphertext,
    credential_hash: input.credentialHash,
    refresh_ciphertext: input.refreshCiphertext,
    credential_expires_at: input.credentialExpiresAt,
    last_used_at: null,
    created_at: now,
    updated_at: now,
    revoked_at: null,
    revoked_reason: null,
  };
}

/** Find a connection by its ID regardless of status. */
export async function findAgentConnectionById(
  db: D1Database,
  connectionId: string,
): Promise<AgentConnectionRow | null> {
  const row = await db
    .prepare(`SELECT ${CONNECTION_COLUMNS} FROM agent_connections WHERE id = ?`)
    .bind(connectionId)
    .first<AgentConnectionRow>();
  return row ?? null;
}

/** Find the non-revoked connection for a `(humanId, agentId)` pair, if any. */
export async function findActiveAgentConnectionByPair(
  db: D1Database,
  humanId: string,
  agentId: string,
): Promise<AgentConnectionRow | null> {
  const row = await db
    .prepare(
      `SELECT ${CONNECTION_COLUMNS}
       FROM agent_connections
       WHERE human_id = ? AND agent_id = ? AND status <> 'revoked'
       LIMIT 1`,
    )
    .bind(humanId, agentId)
    .first<AgentConnectionRow>();
  return row ?? null;
}

/** Find the most recent connection (active, expired, or revoked) for a `(humanId, agentId)` pair. */
export async function findLatestAgentConnectionByPair(
  db: D1Database,
  humanId: string,
  agentId: string,
): Promise<AgentConnectionRow | null> {
  const row = await db
    .prepare(
      `SELECT ${CONNECTION_COLUMNS}
       FROM agent_connections
       WHERE human_id = ? AND agent_id = ?
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 1`,
    )
    .bind(humanId, agentId)
    .first<AgentConnectionRow>();
  return row ?? null;
}

/** Look up a non-revoked connection by its SHA-256 credential digest. */
export async function findAgentConnectionByCredentialHash(
  db: D1Database,
  credentialHash: string,
): Promise<AgentConnectionRow | null> {
  const row = await db
    .prepare(
      `SELECT ${CONNECTION_COLUMNS}
       FROM agent_connections
       WHERE credential_hash = ? AND status <> 'revoked'
       LIMIT 1`,
    )
    .bind(credentialHash)
    .first<AgentConnectionRow>();
  return row ?? null;
}

/** List connections for a publisher along with resolved effective permissions. */
export async function listAgentConnections(
  db: D1Database,
  humanId: string,
  options?: { includeRevoked?: boolean; humanCeiling?: AgentPermissions },
): Promise<AgentConnectionView[]> {
  const includeRevoked = options?.includeRevoked ?? false;
  const sql = includeRevoked
    ? `SELECT ${ALIASED_CONNECTION_COLUMNS}, o.overrides_json AS overrides_json
       FROM agent_connections c
       LEFT JOIN agent_connection_overrides o ON o.connection_id = c.id
       WHERE c.human_id = ?
       ORDER BY c.updated_at DESC, c.id ASC`
    : `SELECT ${ALIASED_CONNECTION_COLUMNS}, o.overrides_json AS overrides_json
       FROM agent_connections c
       LEFT JOIN agent_connection_overrides o ON o.connection_id = c.id
       WHERE c.human_id = ? AND c.status <> 'revoked'
       ORDER BY c.updated_at DESC, c.id ASC`;

  const [globalDefaults, { results }] = await Promise.all([
    readGlobalAgentPermissions(db, humanId),
    db.prepare(sql).bind(humanId).all<AgentConnectionRow & { overrides_json: string | null }>(),
  ]);

  return results.map((row) =>
    buildAgentConnectionView({
      row,
      globalDefaults,
      override: parsePermissionPatchJson(row.overrides_json),
      humanCeiling: options?.humanCeiling,
    }),
  );
}

/** Update stored credential ciphertexts, digest, expiration, and status during rotation or renewal. */
export async function updateAgentConnectionCredentials(
  db: D1Database,
  options: {
    connectionId: string;
    status: ConnectionStatus;
    credentialCiphertext: string | null;
    credentialHash: string | null;
    refreshCiphertext: string | null;
    credentialExpiresAt: number | null;
    now?: number;
  },
): Promise<void> {
  const now = options.now ?? Date.now();
  await db
    .prepare(
      `UPDATE agent_connections
       SET status = ?,
           credential_ciphertext = ?,
           credential_hash = ?,
           refresh_ciphertext = ?,
           credential_expires_at = ?,
           updated_at = ?
       WHERE id = ? AND status <> 'revoked'`,
    )
    .bind(
      options.status,
      options.credentialCiphertext,
      options.credentialHash,
      options.refreshCiphertext,
      options.credentialExpiresAt,
      now,
      options.connectionId,
    )
    .run();
}

/** Record recent credential usage on an active connection. */
export async function touchAgentConnectionUsage(
  db: D1Database,
  connectionId: string,
  now = Date.now(),
): Promise<void> {
  await db
    .prepare(
      `UPDATE agent_connections
       SET last_used_at = ?, updated_at = ?
       WHERE id = ? AND status = 'active'`,
    )
    .bind(now, now, connectionId)
    .run();
}

/** Transition an active connection to `expired` or `reauth_required` when renewal fails or lapses. */
export async function markAgentConnectionStatus(
  db: D1Database,
  options: {
    connectionId: string;
    status: "expired" | "reauth_required";
    now?: number;
  },
): Promise<void> {
  const now = options.now ?? Date.now();
  await db
    .prepare(
      `UPDATE agent_connections
       SET status = ?, updated_at = ?
       WHERE id = ? AND status <> 'revoked'`,
    )
    .bind(options.status, now, options.connectionId)
    .run();
}

/** Immediately revoke one connection and wipe stored credential ciphertexts/hashes. */
export async function revokeAgentConnection(
  db: D1Database,
  options: {
    connectionId: string;
    reason: RevocationReason;
    now?: number;
  },
): Promise<boolean> {
  const now = options.now ?? Date.now();
  const result = await db
    .prepare(
      `UPDATE agent_connections
       SET status = 'revoked',
           credential_ciphertext = NULL,
           credential_hash = NULL,
           refresh_ciphertext = NULL,
           revoked_at = ?,
           revoked_reason = ?,
           updated_at = ?
       WHERE id = ? AND status <> 'revoked'`,
    )
    .bind(now, options.reason, now, options.connectionId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** Immediately revoke all non-revoked agent connections for a publisher account. */
export async function revokeAllHumanAgentConnections(
  db: D1Database,
  options: {
    humanId: string;
    reason: RevocationReason;
    now?: number;
  },
): Promise<number> {
  const now = options.now ?? Date.now();
  const result = await db
    .prepare(
      `UPDATE agent_connections
       SET status = 'revoked',
           credential_ciphertext = NULL,
           credential_hash = NULL,
           refresh_ciphertext = NULL,
           revoked_at = ?,
           revoked_reason = ?,
           updated_at = ?
       WHERE human_id = ? AND status <> 'revoked'`,
    )
    .bind(now, options.reason, now, options.humanId)
    .run();
  return result.meta?.changes ?? 0;
}

/** Append an audited agent activity record with secrets and PII scrubbed. */
export async function recordAgentActivity(
  db: D1Database,
  input: RecordAgentActivityInput,
): Promise<AgentActivityEntry> {
  assertValidAgentId(input.agentId);
  if (!AGENT_ACTIVITY_OUTCOMES.includes(input.outcome)) {
    throw badRequest(`Invalid activity outcome: ${input.outcome}`);
  }
  const at = input.at ?? Date.now();
  const action = scrub(input.action);
  const resource = scrubOptional(input.resource);
  const targetId = scrubOptional(input.targetId);
  const refusalCode = scrubOptional(input.refusalCode);
  const summary = scrubOptional(input.summary);

  const result = await db
    .prepare(
      `INSERT INTO agent_activity (
         at, human_id, agent_id, connection_id, action, resource, target_id,
         outcome, refusal_code, summary
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      at,
      input.humanId,
      input.agentId,
      input.connectionId,
      action,
      resource,
      targetId,
      input.outcome,
      refusalCode,
      summary,
    )
    .run();

  return {
    id: Number(result.meta?.last_row_id ?? 0),
    at,
    human_id: input.humanId,
    agent_id: input.agentId,
    connection_id: input.connectionId,
    action,
    resource,
    target_id: targetId,
    outcome: input.outcome,
    refusal_code: refusalCode,
    summary,
  };
}

/** Query agent activity history for a publisher with optional agent/action/outcome/date filters. */
export async function queryAgentActivity(
  db: D1Database,
  humanId: string,
  filter: AgentActivityFilter = {},
): Promise<AgentActivityEntry[]> {
  const clauses = ["human_id = ?"];
  const binds: unknown[] = [humanId];

  if (filter.agent_id !== undefined) {
    clauses.push("agent_id = ?");
    binds.push(filter.agent_id);
  }
  if (filter.action !== undefined) {
    clauses.push("action = ?");
    binds.push(filter.action);
  }
  if (filter.outcome !== undefined) {
    clauses.push("outcome = ?");
    binds.push(filter.outcome);
  }
  if (filter.from_at !== undefined) {
    clauses.push("at >= ?");
    binds.push(filter.from_at);
  }
  if (filter.to_at !== undefined) {
    clauses.push("at <= ?");
    binds.push(filter.to_at);
  }

  const rawLimit = filter.limit ?? 100;
  const limit = Math.max(1, Math.min(1000, Math.floor(rawLimit)));
  const rawOffset = filter.offset ?? 0;
  const offset = Math.max(0, Math.floor(rawOffset));

  const sql = `
    SELECT id, at, human_id, agent_id, connection_id, action, resource,
           target_id, outcome, refusal_code, summary
    FROM agent_activity
    WHERE ${clauses.join(" AND ")}
    ORDER BY at DESC, id DESC
    LIMIT ? OFFSET ?
  `;
  const { results } = await db
    .prepare(sql)
    .bind(...binds, limit, offset)
    .all<AgentActivityEntry>();
  return results;
}

// Neutralize spreadsheet formula triggers on exported string fields while leaving numeric cells unquoted.
const CSV_FORMULA_PREFIX = /^[\t\r\n ]*[=+\-@]|^[\t\r\n]/;

function escapeCsvCell(value: string | number | null): string {
  if (value === null) {
    return "";
  }
  const raw = String(value);
  const text = typeof value === "string" && CSV_FORMULA_PREFIX.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** Format filtered agent activity history as JSON for export. */
export async function exportAgentActivityJson(
  db: D1Database,
  humanId: string,
  filter: AgentActivityFilter = {},
): Promise<string> {
  const entries = await queryAgentActivity(db, humanId, {
    ...filter,
    limit: filter.limit ?? 1000,
  });
  return JSON.stringify(entries, null, 2);
}

/** Format filtered agent activity history as RFC 4180 CSV for export. */
export async function exportAgentActivityCsv(
  db: D1Database,
  humanId: string,
  filter: AgentActivityFilter = {},
): Promise<string> {
  const entries = await queryAgentActivity(db, humanId, {
    ...filter,
    limit: filter.limit ?? 1000,
  });
  const header = [
    "id",
    "at",
    "human_id",
    "agent_id",
    "connection_id",
    "action",
    "resource",
    "target_id",
    "outcome",
    "refusal_code",
    "summary",
  ].join(",");
  const rows = entries.map((entry) =>
    [
      escapeCsvCell(entry.id),
      escapeCsvCell(entry.at),
      escapeCsvCell(entry.human_id),
      escapeCsvCell(entry.agent_id),
      escapeCsvCell(entry.connection_id),
      escapeCsvCell(entry.action),
      escapeCsvCell(entry.resource),
      escapeCsvCell(entry.target_id),
      escapeCsvCell(entry.outcome),
      escapeCsvCell(entry.refusal_code),
      escapeCsvCell(entry.summary),
    ].join(","),
  );
  return [header, ...rows].join("\n");
}
