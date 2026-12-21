import { describe, expect, it } from "vitest";
import {
  AGENT_ACTIVITY_OUTCOMES,
  AGENT_PERMISSION_SCOPES,
  agentDisplayName,
  CODEX_CLIENT,
  CONNECTION_STATUSES,
  CURSOR_CLIENT,
  DEFAULT_AGENT_PERMISSIONS,
  FULL_HUMAN_PERMISSIONS,
  findKnownAgent,
  isValidAgentId,
  KNOWN_AGENTS,
  MCP_INSPECTOR_CLIENT,
  mergeAgentPermissions,
  OPENCODE_CLIENT,
  REVOCATION_REASONS,
  resolveEffectiveAgentPermissions,
} from "./agents";
import { CLAUDE_CLIENT, CLAUDE_CODE_CLIENT, EDITOR_CLIENT } from "./who_acted";

describe("shared/agents provider-neutral contracts", () => {
  it("lists coding agents separately from testing clients and excludes editor", () => {
    const ids = KNOWN_AGENTS.map((agent) => agent.id);
    expect(ids).toEqual([
      CLAUDE_CLIENT,
      CLAUDE_CODE_CLIENT,
      CODEX_CLIENT,
      CURSOR_CLIENT,
      OPENCODE_CLIENT,
      MCP_INSPECTOR_CLIENT,
    ]);
    expect(ids).not.toContain(EDITOR_CLIENT);

    expect(findKnownAgent(CODEX_CLIENT)?.role).toBe("coding_agent");
    expect(findKnownAgent(CURSOR_CLIENT)?.role).toBe("coding_agent");
    expect(findKnownAgent(OPENCODE_CLIENT)?.role).toBe("coding_agent");
    expect(findKnownAgent(CLAUDE_CLIENT)?.role).toBe("coding_agent");
    expect(findKnownAgent(MCP_INSPECTOR_CLIENT)?.role).toBe("testing_client");
    expect(findKnownAgent("custom-agent")).toBeNull();
  });

  it("blocks editor and malformed client ids while permitting valid coding-agent ids", () => {
    expect(isValidAgentId(EDITOR_CLIENT)).toBe(false);
    expect(isValidAgentId("")).toBe(false);
    expect(isValidAgentId("Codex")).toBe(false);
    expect(isValidAgentId("codex_cli")).toBe(false);
    expect(isValidAgentId("-codex")).toBe(false);

    expect(isValidAgentId(CODEX_CLIENT)).toBe(true);
    expect(isValidAgentId(CURSOR_CLIENT)).toBe(true);
    expect(isValidAgentId(OPENCODE_CLIENT)).toBe(true);
    expect(isValidAgentId(CLAUDE_CLIENT)).toBe(true);
    expect(isValidAgentId(MCP_INSPECTOR_CLIENT)).toBe(true);
    expect(isValidAgentId("custom-mcp-agent")).toBe(true);
  });

  it("resolves human-readable display names with raw-id fallback", () => {
    expect(agentDisplayName(CODEX_CLIENT)).toBe("OpenAI Codex");
    expect(agentDisplayName(MCP_INSPECTOR_CLIENT)).toBe("MCP Inspector");
    expect(agentDisplayName("my-custom-agent")).toBe("my-custom-agent");
  });

  it("inherits global defaults, preserves overrides, and enforces human ceiling", () => {
    const inherited = resolveEffectiveAgentPermissions({
      globalDefaults: DEFAULT_AGENT_PERMISSIONS,
      override: null,
    });
    expect(inherited.source).toBe("global_default");
    expect(inherited.effective).toEqual(DEFAULT_AGENT_PERMISSIONS);

    // Global default change updates inheriting agents immediately.
    const updatedGlobals = mergeAgentPermissions(DEFAULT_AGENT_PERMISSIONS, {
      schedule_send: true,
    });
    const propagated = resolveEffectiveAgentPermissions({
      globalDefaults: updatedGlobals,
      override: null,
    });
    expect(propagated.effective.schedule_send).toBe(true);

    // An explicit override stays intact when globals change.
    const overridden = resolveEffectiveAgentPermissions({
      globalDefaults: updatedGlobals,
      override: { schedule_send: false, subscriber_manage: true },
    });
    expect(overridden.source).toBe("agent_override");
    expect(overridden.effective.schedule_send).toBe(false);
    expect(overridden.effective.subscriber_manage).toBe(true);

    // Human account ceiling overrides even explicit per-agent grants.
    const clamped = resolveEffectiveAgentPermissions({
      globalDefaults: FULL_HUMAN_PERMISSIONS,
      override: { schedule_send: true, subscriber_manage: true },
      humanCeiling: {
        read: true,
        draft_write: true,
        schedule_send: false,
        subscriber_manage: false,
        settings_template: false,
      },
    });
    expect(clamped.effective).toEqual({
      read: true,
      draft_write: true,
      schedule_send: false,
      subscriber_manage: false,
      settings_template: false,
    });
  });

  it("exposes stable lifecycle and audit enum catalogs", () => {
    expect(AGENT_PERMISSION_SCOPES).toHaveLength(5);
    expect(CONNECTION_STATUSES).toEqual(["active", "revoked", "expired", "reauth_required"]);
    expect(REVOCATION_REASONS).toContain("user_disconnected");
    expect(REVOCATION_REASONS).toContain("account_suspended");
    expect(REVOCATION_REASONS).toContain("security_revocation");
    expect(REVOCATION_REASONS).toContain("account_deleted");
    expect(AGENT_ACTIVITY_OUTCOMES).toEqual(["allowed", "denied_permission", "refused", "error"]);
  });
});
