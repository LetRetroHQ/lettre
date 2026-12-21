// Provider-neutral coding-agent contracts (Issue #3): shared between the Worker,
// the dashboard client, and tests so both runtimes agree on agent identifiers, permission
// scopes, inheritance/ceiling rules, connection states, and activity shapes without importing
// runtime-specific code.

import { CLAUDE_CLIENT, CLAUDE_CODE_CLIENT, EDITOR_CLIENT, isClientName } from "./who_acted";

/** Known coding-agent and testing-client identifiers supported by Lettre. */
export const CODEX_CLIENT = "codex";
export const CURSOR_CLIENT = "cursor";
export const OPENCODE_CLIENT = "opencode";
export const MCP_INSPECTOR_CLIENT = "mcp-inspector";

/** Whether a client is an autonomous coding agent or a developer testing client. */
export type AgentRole = "coding_agent" | "testing_client";

/** How a user initiates a connection for a given client. */
export type ConnectionSetupMode = "guided" | "manual";

/** Supported credential/authorization mechanisms handled by backend auth adapters. */
export type AgentAuthMethod =
  | "cloudflare_access_oauth"
  | "app_token"
  | "service_delegate"
  | "dev_token";

/** Static metadata describing a known MCP or CLI client integration. */
export interface KnownAgentDefinition {
  id: string;
  displayName: string;
  role: AgentRole;
  supportsMcp: boolean;
  supportsCli: boolean;
  setupModes: readonly ConnectionSetupMode[];
  supportedAuthMethods: readonly AgentAuthMethod[];
}

/** Catalog of known clients. Custom well-formed client names remain valid via `isValidAgentId`. */
export const KNOWN_AGENTS: readonly KnownAgentDefinition[] = [
  {
    id: CLAUDE_CLIENT,
    displayName: "Claude",
    role: "coding_agent",
    supportsMcp: true,
    supportsCli: false,
    setupModes: ["guided", "manual"],
    supportedAuthMethods: ["cloudflare_access_oauth", "app_token", "dev_token"],
  },
  {
    id: CLAUDE_CODE_CLIENT,
    displayName: "Claude Code",
    role: "coding_agent",
    supportsMcp: true,
    supportsCli: true,
    setupModes: ["guided", "manual"],
    supportedAuthMethods: ["cloudflare_access_oauth", "app_token", "dev_token"],
  },
  {
    id: CODEX_CLIENT,
    displayName: "OpenAI Codex",
    role: "coding_agent",
    supportsMcp: true,
    supportsCli: true,
    setupModes: ["guided", "manual"],
    supportedAuthMethods: ["cloudflare_access_oauth", "app_token", "dev_token"],
  },
  {
    id: CURSOR_CLIENT,
    displayName: "Cursor",
    role: "coding_agent",
    supportsMcp: true,
    supportsCli: true,
    setupModes: ["guided", "manual"],
    supportedAuthMethods: ["cloudflare_access_oauth", "app_token", "dev_token"],
  },
  {
    id: OPENCODE_CLIENT,
    displayName: "OpenCode",
    role: "coding_agent",
    supportsMcp: true,
    supportsCli: true,
    setupModes: ["guided", "manual"],
    supportedAuthMethods: ["cloudflare_access_oauth", "app_token", "dev_token"],
  },
  {
    id: MCP_INSPECTOR_CLIENT,
    displayName: "MCP Inspector",
    role: "testing_client",
    supportsMcp: true,
    supportsCli: false,
    setupModes: ["manual"],
    supportedAuthMethods: ["cloudflare_access_oauth", "app_token", "dev_token"],
  },
] as const;

const AGENTS_BY_ID = new Map(KNOWN_AGENTS.map((agent) => [agent.id, agent]));

/** Whether `id` is a valid non-editor agent identifier (`editor` is reserved for the dashboard). */
export function isValidAgentId(id: string): boolean {
  return id !== EDITOR_CLIENT && isClientName(id);
}

/** Look up metadata for a known client id, or null for custom well-formed client names. */
export function findKnownAgent(id: string): KnownAgentDefinition | null {
  return AGENTS_BY_ID.get(id) ?? null;
}

/** Human-readable name for an agent id, falling back to the raw id for custom clients. */
export function agentDisplayName(id: string): string {
  return AGENTS_BY_ID.get(id)?.displayName ?? id;
}

/** Capability scopes governing what a connected agent may do on a publisher's behalf. */
export const AGENT_PERMISSION_SCOPES = [
  "read",
  "draft_write",
  "schedule_send",
  "subscriber_manage",
  "settings_template",
] as const;

export type AgentPermissionScope = (typeof AGENT_PERMISSION_SCOPES)[number];

/** Boolean permission map across every capability scope. */
export type AgentPermissions = Record<AgentPermissionScope, boolean>;

/** Partial permission patch used for global defaults or per-agent overrides. */
export type AgentPermissionPatch = Partial<AgentPermissions>;

/** Default global agent permissions applied when a publisher has not customized them. */
export const DEFAULT_AGENT_PERMISSIONS: AgentPermissions = {
  read: true,
  draft_write: true,
  schedule_send: false,
  subscriber_manage: false,
  settings_template: false,
};

/** Full human-account permission ceiling (used when an account has full authoring access). */
export const FULL_HUMAN_PERMISSIONS: AgentPermissions = {
  read: true,
  draft_write: true,
  schedule_send: true,
  subscriber_manage: true,
  settings_template: true,
};

/** Whether permissions come from inherited global defaults or an explicit per-agent override. */
export type AgentPermissionSource = "global_default" | "agent_override";

/** Effective resolved permissions for a connection after inheritance and human ceiling clamping. */
export interface EffectiveAgentPermissions {
  effective: AgentPermissions;
  source: AgentPermissionSource;
  globalDefaults: AgentPermissions;
  override: AgentPermissionPatch | null;
  humanCeiling: AgentPermissions;
}

/** Merge a base permission map with an optional partial patch, returning a complete map. */
export function mergeAgentPermissions(
  base: AgentPermissions,
  patch?: AgentPermissionPatch | null,
): AgentPermissions {
  const out = { ...base };
  if (!patch) {
    return out;
  }
  for (const scope of AGENT_PERMISSION_SCOPES) {
    const val = patch[scope];
    if (typeof val === "boolean") {
      out[scope] = val;
    }
  }
  return out;
}

/**
 * Compute effective agent permissions under the agreed inheritance rules:
 * 1. New connections inherit global defaults (`override === null`).
 * 2. Updating global defaults immediately updates inheriting connections.
 * 3. Explicit per-agent overrides remain unchanged when global defaults update.
 * 4. Human account permissions act as the maximum ceiling.
 */
export function resolveEffectiveAgentPermissions(options: {
  globalDefaults: AgentPermissions;
  override: AgentPermissionPatch | null;
  humanCeiling?: AgentPermissions;
}): EffectiveAgentPermissions {
  const ceiling = options.humanCeiling ?? FULL_HUMAN_PERMISSIONS;
  const source: AgentPermissionSource =
    options.override !== null ? "agent_override" : "global_default";
  const raw =
    options.override !== null
      ? mergeAgentPermissions(options.globalDefaults, options.override)
      : { ...options.globalDefaults };
  const effective = { ...raw };
  for (const scope of AGENT_PERMISSION_SCOPES) {
    effective[scope] = Boolean(raw[scope] && ceiling[scope]);
  }
  return {
    effective,
    source,
    globalDefaults: { ...options.globalDefaults },
    override: options.override ? { ...options.override } : null,
    humanCeiling: { ...ceiling },
  };
}

/** Lifecycle status of a backend-managed agent connection. */
export const CONNECTION_STATUSES = ["active", "revoked", "expired", "reauth_required"] as const;

export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** Why a connection was revoked. */
export const REVOCATION_REASONS = [
  "user_disconnected",
  "credential_rotated",
  "account_suspended",
  "security_revocation",
  "account_deleted",
] as const;

export type RevocationReason = (typeof REVOCATION_REASONS)[number];

/** Account-level lifecycle events that cascade-revoke agent access. */
export type AccountLifecycleEvent = "account_suspended" | "security_revocation" | "account_deleted";

/** Public/dashboard representation of a connected agent (never contains credential secrets). */
export interface AgentConnectionView {
  id: string;
  human_id: string;
  human_email: string | null;
  agent_id: string;
  display_name: string;
  role: AgentRole;
  auth_method: AgentAuthMethod;
  status: ConnectionStatus;
  permissions: EffectiveAgentPermissions;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  credential_expires_at: number | null;
  revoked_at: number | null;
  revoked_reason: RevocationReason | null;
}

/** Outcome of an audited agent action. */
export const AGENT_ACTIVITY_OUTCOMES = [
  "allowed",
  "denied_permission",
  "refused",
  "error",
] as const;

export type AgentActivityOutcome = (typeof AGENT_ACTIVITY_OUTCOMES)[number];

/** Structured agent activity audit entry (contains no subscriber PII or secrets). */
export interface AgentActivityEntry {
  id: number;
  at: number;
  human_id: string;
  agent_id: string;
  connection_id: string | null;
  action: string;
  resource: string | null;
  target_id: string | null;
  outcome: AgentActivityOutcome;
  refusal_code: string | null;
  summary: string | null;
}

/** Filter parameters for viewing and exporting agent activity history. */
export interface AgentActivityFilter {
  agent_id?: string;
  action?: string;
  outcome?: AgentActivityOutcome;
  from_at?: number;
  to_at?: number;
  limit?: number;
  offset?: number;
}
