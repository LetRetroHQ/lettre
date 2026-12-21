import { createExecutionContext, env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODEX_CLIENT,
  CURSOR_CLIENT,
  DEFAULT_AGENT_PERMISSIONS,
  FULL_HUMAN_PERMISSIONS,
  MCP_INSPECTOR_CLIENT,
  OPENCODE_CLIENT,
} from "../shared/agents";
import { CLAUDE_CLIENT, EDITOR_CLIENT } from "../shared/who_acted";
import {
  type AccountLifecycleState,
  AgentCredentialManager,
  AuthAdapterRegistry,
  type CloudflareAccessAuthAdapter,
  createDefaultAuthRegistry,
} from "../src/agents/auth_adapter";
import { AgentLifecycleService } from "../src/agents/lifecycle";
import {
  ADMIN_ROUTE_AGENT_SCOPES,
  AGENT_ACTION_CONFIRMATION_RULES,
  checkAgentPermission,
  confirmationRulesForAction,
  MCP_TOOL_PERMISSIONS,
  requiredScopeForTool,
  resolveConnectionPermissions,
  setConnectionPermissionOverride,
  updateGlobalPermissions,
} from "../src/agents/permissions";
import { setAccountStatusProvider } from "../src/agents/runtime";
import { createRouter } from "../src/app";
import { verifyDevToken } from "../src/auth/dev_token";
import { authenticateWithDetails } from "../src/auth/middleware";
import {
  exportAgentActivityCsv,
  exportAgentActivityJson,
  findAgentConnectionById,
  listAgentConnections,
  queryAgentActivity,
  recordAgentActivity,
} from "../src/db/agents";
import { type AppEnv, getConfig } from "../src/env";
import { HttpError } from "../src/lib/errors";
import { pathRequest, TOOL_DEFS } from "../src/mcp/tools";
import { accessDeployment } from "./support/access";
import { resetDatabase } from "./support/fixtures";
import { adminAuth, base, DEV_SECRET, readJson } from "./support/http";

beforeEach(resetDatabase);
afterEach(() => {
  setAccountStatusProvider(null);
  vi.restoreAllMocks();
});

function appEnv(): AppEnv {
  return env as AppEnv;
}

function makeService(options?: {
  accountState?: AccountLifecycleState;
  cloudflareHooks?: ConstructorParameters<typeof CloudflareAccessAuthAdapter>[1];
}) {
  const registry = createDefaultAuthRegistry({
    credentialSecret: appEnv().EMAIL_CREDENTIAL_KEY,
    devAuthSecret: appEnv().DEV_AUTH_SECRET,
    cloudflareHooks: options?.cloudflareHooks,
  });
  return new AgentLifecycleService(env.DB, registry, {
    accountStatusProvider: options?.accountState
      ? async () => options.accountState ?? { active: true }
      : undefined,
  });
}

describe("Phase 1 provider-neutral agent connection lifecycle", () => {
  it("supports a single shared model across Claude, Codex, Cursor, OpenCode, and MCP Inspector", async () => {
    const service = makeService();
    for (const agentId of [
      CLAUDE_CLIENT,
      CODEX_CLIENT,
      CURSOR_CLIENT,
      OPENCODE_CLIENT,
      MCP_INSPECTOR_CLIENT,
    ]) {
      const result = await service.connect({
        humanId: "human-1",
        humanEmail: "publisher@example.com",
        agentId,
        authMethod: "app_token",
      });
      expect(result.connection.agent_id).toBe(agentId);
      expect(result.connection.human_id).toBe("human-1");
      expect(result.connection.status).toBe("active");
      expect(result.presentedSecret).toMatch(/^lta_/);
    }

    const listed = await listAgentConnections(env.DB, "human-1");
    expect(listed).toHaveLength(5);
    // Secret material never appears on list/read views.
    for (const view of listed) {
      expect("credential_ciphertext" in view).toBe(false);
      expect("presentedSecret" in view).toBe(false);
    }
  });

  it("encrypts and digests credentials at rest rather than storing plaintext secrets", async () => {
    const service = makeService();
    const created = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
    });

    const row = await findAgentConnectionById(env.DB, created.connection.id);
    expect(row).not.toBeNull();
    expect(created.presentedSecret).not.toBeNull();
    expect(row?.credential_ciphertext).not.toBeNull();
    expect(row?.credential_ciphertext).not.toContain(created.presentedSecret ?? "");
    expect(row?.credential_hash).toHaveLength(64);
    expect(row?.refresh_ciphertext).not.toBeNull();

    const manager = new AgentCredentialManager(appEnv().EMAIL_CREDENTIAL_KEY);
    const decrypted = await manager.unwrapAccessToken(row?.credential_ciphertext ?? "");
    expect(decrypted).toBe(created.presentedSecret);
  });

  it("enforces one active connection per (human_id, agent_id) and rejects editor impersonation", async () => {
    const service = makeService();
    await expect(
      service.connect({
        humanId: "human-1",
        humanEmail: "publisher@example.com",
        agentId: EDITOR_CLIENT,
        authMethod: "app_token",
      }),
    ).rejects.toBeInstanceOf(HttpError);

    // SQLite CHECK constraint also blocks editor even outside the service layer.
    await expect(
      env.DB.prepare(
        `INSERT INTO agent_connections (id, human_id, agent_id, display_name, role, auth_method, status, created_at, updated_at)
         VALUES ('bad-1', 'human-1', 'editor', 'Editor', 'coding_agent', 'app_token', 'active', 1, 1)`,
      ).run(),
    ).rejects.toThrow();

    await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
    });

    // Duplicate active connection for same human+agent fails unless rotateIfExists is set.
    await expect(
      service.connect({
        humanId: "human-1",
        humanEmail: "publisher@example.com",
        agentId: CODEX_CLIENT,
        authMethod: "app_token",
      }),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });

    // Rotating replaces credential while preserving the single connection id.
    const rotated = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
      rotateIfExists: true,
    });
    expect(rotated.rotated).toBe(true);
    expect(await listAgentConnections(env.DB, "human-1")).toHaveLength(1);
  });

  it("authenticates separated identities and auto-renews expiring app and dev tokens", async () => {
    const service = makeService();
    const baseNow = 1_700_000_000_000;
    const connected = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CURSOR_CLIENT,
      authMethod: "app_token",
      ttlMs: 10_000,
      now: baseNow,
    });

    const firstSecret = connected.presentedSecret ?? "";
    const auth = await service.authenticateBySecret(firstSecret, {
      expectedAgentId: CURSOR_CLIENT,
      now: baseNow + 9_500,
    });
    expect(auth.ok).toBe(true);
    if (!auth.ok) {
      throw new Error("Expected auth success");
    }
    expect(auth.identity).toEqual({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CURSOR_CLIENT,
      displayName: "Cursor",
      role: "coding_agent",
      connectionId: connected.connection.id,
      authMethod: "app_token",
    });
    // Sliding renewal keeps stateless MCP bearer credentials valid while extending expiry;
    // explicit rotation swaps the secret and immediately invalidates the old one.
    expect(auth.renewed).toBe(true);
    expect(auth.rotatedSecret).toBeNull();
    expect(auth.connection.credential_expires_at).toBeGreaterThan(baseNow + 10_000);

    const continuedAuth = await service.authenticateBySecret(firstSecret, {
      now: baseNow + 11_000,
    });
    expect(continuedAuth.ok).toBe(true);

    const rotated = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CURSOR_CLIENT,
      authMethod: "app_token",
      rotateIfExists: true,
      now: baseNow + 12_000,
    });
    expect(rotated.presentedSecret).toMatch(/^lta_/);
    expect(rotated.presentedSecret).not.toBe(firstSecret);

    const stale = await service.authenticateBySecret(firstSecret, { now: baseNow + 12_100 });
    expect(stale).toEqual({ ok: false, reason: "invalid_credential" });

    const nextAuth = await service.authenticateBySecret(rotated.presentedSecret ?? "", {
      now: baseNow + 12_200,
    });
    expect(nextAuth.ok).toBe(true);
  });

  it("supports dev_token and marks non-renewable expired cloudflare_access_oauth as reauth_required", async () => {
    const revokeSpy = vi.fn(async () => {});
    const service = makeService({
      cloudflareHooks: {
        revokeToken: revokeSpy,
      },
    });
    const baseNow = 1_700_000_000_000;

    const devConn = await service.connect({
      humanId: "human-dev",
      humanEmail: "dev@example.com",
      agentId: OPENCODE_CLIENT,
      authMethod: "dev_token",
      ttlMs: 60_000,
      now: baseNow,
    });
    const devAuth = await service.authenticateBySecret(devConn.presentedSecret ?? "", {
      now: baseNow + 1_000,
    });
    expect(devAuth.ok).toBe(true);

    const cfConn = await service.connect({
      humanId: "human-cf",
      humanEmail: "cf@example.com",
      agentId: CLAUDE_CLIENT,
      authMethod: "cloudflare_access_oauth",
      externalAccessToken: "cf-access-jwt",
      externalRefreshToken: "cf-refresh-tok",
      externalExpiresAt: baseNow + 5_000,
      now: baseNow,
    });

    const expiredCf = await service.authenticateBySecret("cf-access-jwt", {
      now: baseNow + 6_000,
    });
    expect(expiredCf).toEqual({ ok: false, reason: "reauth_required" });

    const disconnected = await service.disconnect({
      humanId: "human-cf",
      connectionId: cfConn.connection.id,
      now: baseNow + 7_000,
    });
    expect(disconnected).toBe(true);
    expect(revokeSpy).toHaveBeenCalledWith("cf-refresh-tok");
  });

  it("revokes immediately on disconnect while keeping agents connected across dashboard logout", async () => {
    const service = makeService();
    const codex = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
    });

    // Dashboard logout preserves active agent connections.
    const logout = await service.handleDashboardLogout("human-1");
    expect(logout.disconnectedCount).toBe(0);
    expect(logout.preservedConnections).toHaveLength(1);
    expect((await service.authenticateBySecret(codex.presentedSecret ?? "")).ok).toBe(true);

    // Explicit disconnect revokes immediately and lets the user reconnect later cleanly.
    const disconnected = await service.disconnect({
      humanId: "human-1",
      connectionId: codex.connection.id,
    });
    expect(disconnected).toBe(true);

    const afterDisconnect = await service.authenticateBySecret(codex.presentedSecret ?? "");
    expect(afterDisconnect).toEqual({ ok: false, reason: "invalid_credential" });

    const reconnected = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
    });
    expect(reconnected.connection.id).not.toBe(codex.connection.id);
    expect(reconnected.connection.status).toBe("active");
  });

  it("cascade-revokes all connections for a human on suspension, security revocation, or deletion", async () => {
    const service = makeService();
    const c1 = await service.connect({
      humanId: "human-target",
      humanEmail: "target@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
    });
    const c2 = await service.connect({
      humanId: "human-target",
      humanEmail: "target@example.com",
      agentId: CURSOR_CLIENT,
      authMethod: "app_token",
    });
    const other = await service.connect({
      humanId: "human-other",
      humanEmail: "other@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
    });

    const outcome = await service.handleAccountLifecycleEvent({
      humanId: "human-target",
      event: "security_revocation",
    });
    expect(outcome.revokedCount).toBe(2);

    expect((await service.authenticateBySecret(c1.presentedSecret ?? "")).ok).toBe(false);
    expect((await service.authenticateBySecret(c2.presentedSecret ?? "")).ok).toBe(false);
    expect((await service.authenticateBySecret(other.presentedSecret ?? "")).ok).toBe(true);

    // Suspended account provider hook also cascade-revokes during live authentication.
    const suspendedService = makeService({
      accountState: { active: false, suspended: true },
    });
    const suspendedAuth = await suspendedService.authenticateBySecret(other.presentedSecret ?? "");
    expect(suspendedAuth).toEqual({ ok: false, reason: "account_inactive" });
    expect(await listAgentConnections(env.DB, "human-other")).toHaveLength(0);
  });
});

describe("Phase 1 server-side permissions, inheritance, and MCP coverage", () => {
  it("propagates global defaults immediately, preserves overrides, and enforces non-fatal denials", async () => {
    const service = makeService();
    const codex = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
    });
    const cursor = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CURSOR_CLIENT,
      authMethod: "app_token",
    });

    expect(codex.connection.permissions.effective).toEqual(DEFAULT_AGENT_PERMISSIONS);

    // Pin cursor to explicit schedule_send = false override.
    await setConnectionPermissionOverride(env.DB, {
      humanId: "human-1",
      connectionId: cursor.connection.id,
      updatedByHumanId: "human-1",
      override: { schedule_send: false },
    });

    // Enable schedule_send globally -> codex inherits immediately; cursor stays overridden.
    await updateGlobalPermissions(env.DB, {
      humanId: "human-1",
      updatedByHumanId: "human-1",
      patch: { schedule_send: true },
    });

    const codexPerms = await resolveConnectionPermissions(env.DB, {
      humanId: "human-1",
      connectionId: codex.connection.id,
    });
    const cursorPerms = await resolveConnectionPermissions(env.DB, {
      humanId: "human-1",
      connectionId: cursor.connection.id,
    });
    expect(codexPerms.effective.schedule_send).toBe(true);
    expect(codexPerms.source).toBe("global_default");
    expect(cursorPerms.effective.schedule_send).toBe(false);
    expect(cursorPerms.source).toBe("agent_override");

    // Denied action returns non-fatal refusal and logs to activity history; agent can continue reading.
    const denied = await checkAgentPermission(env.DB, {
      humanId: "human-1",
      connectionId: cursor.connection.id,
      agentId: CURSOR_CLIENT,
      action: "schedule_send",
      scope: "schedule_send",
      targetId: "post-1",
    });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.refusalCode).toBe("forbidden");
    }

    const permitted = await checkAgentPermission(env.DB, {
      humanId: "human-1",
      connectionId: cursor.connection.id,
      agentId: CURSOR_CLIENT,
      action: "search_posts",
      scope: "read",
    });
    expect(permitted.allowed).toBe(true);

    // Human ceiling blocks capability even when global/override enable it.
    const ceilingDenied = await checkAgentPermission(env.DB, {
      humanId: "human-1",
      connectionId: codex.connection.id,
      agentId: CODEX_CLIENT,
      action: "schedule_send",
      scope: "schedule_send",
      humanCeiling: { ...FULL_HUMAN_PERMISSIONS, schedule_send: false },
    });
    expect(ceilingDenied.allowed).toBe(false);

    const history = await queryAgentActivity(env.DB, "human-1", { outcome: "denied_permission" });
    expect(history).toHaveLength(2);
    expect(history[0]?.refusal_code).toBe("forbidden");
  });

  it("maps every existing MCP tool (plus lettre_api_read) to a permission scope and confirmation rule", () => {
    const toolNames = [...TOOL_DEFS.map((t) => t.name), "lettre_api_read"];
    for (const toolName of toolNames) {
      expect(requiredScopeForTool(toolName)).not.toBeNull();
    }
    expect(Object.keys(MCP_TOOL_PERMISSIONS).sort()).toEqual(toolNames.sort());
    expect(confirmationRulesForAction("import_subscribers")).toEqual(
      AGENT_ACTION_CONFIRMATION_RULES.import_subscribers,
    );
    expect(confirmationRulesForAction("update_template")).toEqual(["remake_required"]);
  });

  it("scrubs PII/tokens in agent activity, supports agent/action/date filtering, and exports JSON/CSV", async () => {
    const service = makeService();
    const codex = await service.connect({
      humanId: "human-1",
      humanEmail: "publisher@example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
    });

    await recordAgentActivity(env.DB, {
      at: 1000,
      humanId: "human-1",
      agentId: CODEX_CLIENT,
      connectionId: codex.connection.id,
      action: "save_draft",
      resource: "posts",
      targetId: "post-1",
      outcome: "allowed",
      summary: "Draft touched subscriber alice@secret.example via /unsubscribe?token=abc123",
    });
    await recordAgentActivity(env.DB, {
      at: 2000,
      humanId: "human-1",
      agentId: CURSOR_CLIENT,
      connectionId: null,
      action: "schedule_send",
      resource: "sends",
      targetId: "send-2",
      outcome: "denied_permission",
      refusalCode: "forbidden",
      summary: 'Denied "schedule_send", reason: policy',
    });

    const filtered = await queryAgentActivity(env.DB, "human-1", {
      agent_id: CODEX_CLIENT,
      action: "save_draft",
      from_at: 500,
      to_at: 1500,
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.summary).toBe(
      "Draft touched subscriber …@secret.example via /unsubscribe?token=…",
    );
    expect(filtered[0]?.summary).not.toContain("alice");
    expect(filtered[0]?.summary).not.toContain("abc123");

    const exportedJson = await exportAgentActivityJson(env.DB, "human-1", {
      from_at: 1500,
    });
    const parsedJson = JSON.parse(exportedJson) as Array<{ action: string }>;
    expect(parsedJson).toHaveLength(1);
    expect(parsedJson[0]?.action).toBe("schedule_send");

    const exportedCsv = await exportAgentActivityCsv(env.DB, "human-1");
    const lines = exportedCsv.split("\n");
    expect(lines[0]).toContain("agent_id,connection_id,action");
    expect(exportedCsv).toContain('"Denied ""schedule_send"", reason: policy"');
  });

  it("rejects unknown auth methods via AuthAdapterRegistry", () => {
    const registry = new AuthAdapterRegistry([]);
    expect(registry.has("app_token")).toBe(false);
    expect(() => registry.get("app_token")).toThrow();
  });
});

async function callMcpRpc(
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
  query = "",
) {
  return SELF.fetch(`${base}/api/mcp${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("Issue #3 end-to-end HTTP API, live MCP enforcement, attribution, and security", () => {
  const OWNER = { email: "publisher@example.com", client: "editor" };

  it("connects agents over HTTP, binds attribution, enforces permissions/overrides, and records activity", async () => {
    const ownerHeaders = {
      ...(await adminAuth(OWNER)),
      "content-type": "application/json",
    };

    // 1. Connect Codex and Cursor via backend-managed app tokens.
    const connectCodex = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CODEX_CLIENT }),
    });
    expect(connectCodex.status).toBe(201);
    const codexData = (await readJson(connectCodex)) as {
      connection: { id: string; agent_id: string };
      secret: string;
    };
    expect(codexData.secret).toMatch(/^lta_/);

    const connectCursor = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CURSOR_CLIENT }),
    });
    expect(connectCursor.status).toBe(201);
    const cursorData = (await readJson(connectCursor)) as {
      connection: { id: string; agent_id: string };
      secret: string;
    };

    // 2. Codex saves a draft through /api/mcp -> attributed to "codex", never "editor" or "claude".
    const codexBearer = { Authorization: `Bearer ${codexData.secret}` };
    const draftRes = await callMcpRpc(codexBearer, "tools/call", {
      name: "save_draft",
      arguments: { subject: "From Codex MCP", markdown: "Hello readers" },
    });
    expect(draftRes.status).toBe(200);
    const draftRpc = await readJson(draftRes);
    expect(draftRpc.result.isError).toBe(false);
    const draftPayload = JSON.parse(draftRpc.result.content[0].text);
    expect(draftPayload.post).toMatchObject({
      subject: "From Codex MCP",
      author: "publisher@example.com",
      author_client: CODEX_CLIENT,
    });

    // 3. Default permissions deny schedule_send cleanly while letting Codex continue reading.
    const deniedRes = await callMcpRpc(codexBearer, "tools/call", {
      name: "schedule_send",
      arguments: { id: draftPayload.post.id },
    });
    expect(deniedRes.status).toBe(200);
    const deniedRpc = await readJson(deniedRes);
    expect(deniedRpc.result.isError).toBe(true);
    expect(deniedRpc.result.content[0].text).toContain("Refused: HTTP 403 forbidden.");

    const readAfterDenied = await callMcpRpc(codexBearer, "tools/call", {
      name: "get_post",
      arguments: { id: draftPayload.post.id },
    });
    expect((await readJson(readAfterDenied)).result.isError).toBe(false);

    // 4. Pin Cursor with schedule_send: false override, then enable schedule_send globally.
    const overrideRes = await SELF.fetch(
      `${base}/api/agents/${cursorData.connection.id}/permissions`,
      {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({ schedule_send: false }),
      },
    );
    expect(overrideRes.status).toBe(200);

    const globalRes = await SELF.fetch(`${base}/api/agents/permissions/global`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ schedule_send: true }),
    });
    expect(globalRes.status).toBe(200);

    // Cursor remains denied (override preserved), while inheriting Codex can now proceed past permission gate.
    const cursorDenied = await callMcpRpc(
      { Authorization: `Bearer ${cursorData.secret}` },
      "tools/call",
      { name: "schedule_send", arguments: { id: draftPayload.post.id } },
    );
    expect((await readJson(cursorDenied)).result.content[0].text).toContain("HTTP 403 forbidden");

    const codexPermitted = await callMcpRpc(codexBearer, "tools/call", {
      name: "schedule_send",
      arguments: { id: draftPayload.post.id },
    });
    // Codex passed the permission gate and reached the route itself (which returns a send or provider refusal).
    expect((await readJson(codexPermitted)).result.content[0].text).not.toContain(
      "HTTP 403 forbidden",
    );

    // 5. Activity log & CSV/JSON exports record actions, filter properly, and reject bulk read via lettre_api_read.
    const activityRes = await SELF.fetch(`${base}/api/agents/activity?agent_id=${CODEX_CLIENT}`, {
      headers: await adminAuth(OWNER),
    });
    expect(activityRes.status).toBe(200);
    const activityJson = (await readJson(activityRes)) as {
      activity: Array<{ agent_id: string; action: string; outcome: string }>;
    };
    expect(
      activityJson.activity.some((a) => a.action === "save_draft" && a.outcome === "allowed"),
    ).toBe(true);
    expect(
      activityJson.activity.some(
        (a) => a.action === "schedule_send" && a.outcome === "denied_permission",
      ),
    ).toBe(true);

    const csvExport = await SELF.fetch(
      `${base}/api/agents/activity/export?format=csv&agent_id=${CODEX_CLIENT}`,
      { headers: await adminAuth(OWNER) },
    );
    expect(csvExport.status).toBe(200);
    expect(csvExport.headers.get("content-type")).toContain("text/csv");
    expect(await csvExport.text()).toContain("save_draft");

    const bulkReadDenied = await callMcpRpc(codexBearer, "tools/call", {
      name: "lettre_api_read",
      arguments: { path: "/api/agents/activity/export" },
    });
    expect((await readJson(bulkReadDenied)).result.content[0].text).toContain(
      "isn't a route this reads",
    );

    // 6. Anti-impersonation & privilege boundary enforcement on bound credentials.
    const spoofEditor = await callMcpRpc(
      { ...codexBearer, "Lettre-Client": EDITOR_CLIENT },
      "tools/call",
      { name: "get_publication", arguments: {} },
    );
    expect(spoofEditor.status).toBe(403);

    const spoofCursor = await callMcpRpc(
      { ...codexBearer, "Lettre-Client": CURSOR_CLIENT },
      "tools/call",
      { name: "get_publication", arguments: {} },
    );
    expect(spoofCursor.status).toBe(403);

    const agentCannotManageSelf = await SELF.fetch(`${base}/api/agents/permissions/global`, {
      method: "PUT",
      headers: { ...codexBearer, "content-type": "application/json" },
      body: JSON.stringify({ subscriber_manage: true }),
    });
    expect(agentCannotManageSelf.status).toBe(403);

    // 7. Disconnecting Codex immediately revokes its secret; Cursor remains connected until revoke-all.
    const delRes = await SELF.fetch(`${base}/api/agents/${codexData.connection.id}`, {
      method: "DELETE",
      headers: await adminAuth(OWNER),
    });
    expect(delRes.status).toBe(200);

    const afterRevoke = await callMcpRpc(codexBearer, "tools/list", {});
    expect(afterRevoke.status).toBe(401);

    const revokeAllRes = await SELF.fetch(`${base}/api/agents/revoke-all`, {
      method: "POST",
      headers: await adminAuth(OWNER),
    });
    expect(revokeAllRes.status).toBe(200);
    expect((await readJson(revokeAllRes)).revoked_count).toBe(1);

    const cursorAfterRevokeAll = await callMcpRpc(
      { Authorization: `Bearer ${cursorData.secret}` },
      "tools/list",
      {},
    );
    expect(cursorAfterRevokeAll.status).toBe(401);
  });

  it("supports stateless ?agent= attribution, OpenCode/Cursor/Codex headers, and blocks Inspector Direct Mode while allowing Proxy Mode", async () => {
    const devHeaders = await adminAuth({ email: "publisher@example.com", client: OPENCODE_CLIENT });

    // OpenCode header attribution without pre-registered app_token works seamlessly.
    const opencodeDraft = await callMcpRpc(devHeaders, "tools/call", {
      name: "save_draft",
      arguments: { subject: "From OpenCode Header" },
    });
    expect(JSON.parse((await readJson(opencodeDraft)).result.content[0].text).post).toMatchObject({
      author_client: OPENCODE_CLIENT,
    });

    // ?agent=codex query attribution overrides omitted/other non-editor client cleanly.
    const baseAuth = await adminAuth({ email: "publisher@example.com" });
    const codexDraft = await callMcpRpc(
      baseAuth,
      "tools/call",
      { name: "save_draft", arguments: { subject: "From Codex Query" } },
      `?agent=${CODEX_CLIENT}`,
    );
    expect(JSON.parse((await readJson(codexDraft)).result.content[0].text).post).toMatchObject({
      author_client: CODEX_CLIENT,
    });

    // ?agent=editor is strictly refused.
    const editorQuery = await callMcpRpc(
      baseAuth,
      "tools/call",
      { name: "get_publication", arguments: {} },
      "?agent=editor",
    );
    expect(editorQuery.status).toBe(403);

    // MCP Inspector Proxy Mode (no Sec-Fetch-Site browser header) works; Direct Mode (cross-site browser header) is blocked.
    const proxyRes = await callMcpRpc(
      await adminAuth({ email: "publisher@example.com", client: MCP_INSPECTOR_CLIENT }),
      "tools/list",
      {},
    );
    expect(proxyRes.status).toBe(200);

    const directBrowserRes = await callMcpRpc(
      {
        ...baseAuth,
        Origin: "http://localhost:6274",
        "Sec-Fetch-Site": "cross-site",
      },
      "tools/list",
      {},
    );
    expect(directBrowserRes.status).toBe(403);

    // Non-browser connector origins (OpenAI / Claude) without Sec-Fetch-Site are accepted.
    const connectorRes = await callMcpRpc(
      { ...baseAuth, Origin: "https://chatgpt.com" },
      "ping",
      {},
    );
    expect(connectorRes.status).toBe(200);
  });
});

describe("Security hardening & review regression fixes", () => {
  const OWNER = { email: "Publisher@Example.com", client: "editor" };

  it("maps every admin HTTP route in ADMIN_ROUTE_AGENT_SCOPES without unmapped gaps", () => {
    const router = createRouter(getConfig(env as AppEnv));
    const adminKeys = router.routes
      .filter((r) => r.def.access === "admin")
      .map((r) => `${r.def.method} ${r.def.path}`);
    expect(adminKeys.length).toBeGreaterThan(20);
    for (const key of adminKeys) {
      expect(
        ADMIN_ROUTE_AGENT_SCOPES[key],
        `Missing ADMIN_ROUTE_AGENT_SCOPES entry for ${key}`,
      ).toBeDefined();
    }
  });

  it("enforces agent permissions, dashboard-only blocks, and activity logging on direct REST API calls", async () => {
    const ownerHeaders = {
      ...(await adminAuth(OWNER)),
      "content-type": "application/json",
    };

    const connectCodex = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CODEX_CLIENT }),
    });
    expect(connectCodex.status).toBe(201);
    const { secret } = (await readJson(connectCodex)) as { secret: string };
    const bearer = { Authorization: `Bearer ${secret}`, "content-type": "application/json" };

    // Permitted read/draft REST calls succeed and log REST activity.
    const createDraftRes = await SELF.fetch(`${base}/api/posts`, {
      method: "POST",
      headers: bearer,
      body: JSON.stringify({ subject: "Direct REST Draft", markdown: "Allowed draft" }),
    });
    expect(createDraftRes.status).toBe(201);
    const { post } = (await readJson(createDraftRes)) as { post: { id: string } };

    // Disallowed high-impact scopes on REST are blocked (403) at the router middleware.
    const scheduleRes = await SELF.fetch(`${base}/api/posts/${post.id}/schedule`, {
      method: "POST",
      headers: bearer,
      body: JSON.stringify({}),
    });
    expect(scheduleRes.status).toBe(403);

    const settingsRes = await SELF.fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: bearer,
      body: JSON.stringify({ publication_name: "Hijacked" }),
    });
    expect(settingsRes.status).toBe(403);

    const addSubscriberRes = await SELF.fetch(`${base}/api/subscribers`, {
      method: "POST",
      headers: bearer,
      body: JSON.stringify({ email: "victim@example.com" }),
    });
    expect(addSubscriberRes.status).toBe(403);

    // Dashboard-only & bulk routes are blocked even with an agent credential.
    const exportSubscribersRes = await SELF.fetch(`${base}/api/subscribers/export`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(exportSubscribersRes.status).toBe(403);

    // Agent management read/export endpoints reject agent credentials too.
    for (const path of ["/api/agents", "/api/agents/activity", "/api/agents/activity/export"]) {
      const mgmtRes = await SELF.fetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      expect(mgmtRes.status, `Expected 403 for ${path}`).toBe(403);
    }

    // Activity table records both permitted REST draft write and denied REST attempts.
    const activityRes = await SELF.fetch(`${base}/api/agents/activity?agent_id=${CODEX_CLIENT}`, {
      headers: await adminAuth(OWNER),
    });
    expect(activityRes.status).toBe(200);
    const { activity } = (await readJson(activityRes)) as {
      activity: Array<{ action: string; outcome: string }>;
    };
    expect(activity.some((a) => a.action === "POST /api/posts" && a.outcome === "allowed")).toBe(
      true,
    );
    expect(
      activity.some(
        (a) => a.action === "POST /api/posts/:id/schedule" && a.outcome === "denied_permission",
      ),
    ).toBe(true);
  });

  it("fails closed when a revoked Bearer lta_ token is sent alongside a valid human token", async () => {
    const ownerHeaders = {
      ...(await adminAuth(OWNER)),
      "content-type": "application/json",
    };
    const connectRes = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CODEX_CLIENT }),
    });
    const { connection, secret } = (await readJson(connectRes)) as {
      connection: { id: string };
      secret: string;
    };

    const revokeRes = await SELF.fetch(`${base}/api/agents/${connection.id}`, {
      method: "DELETE",
      headers: await adminAuth(OWNER),
    });
    expect(revokeRes.status).toBe(200);

    // Even when paired with another Authorization or dev/access header shape, lta_ must fail closed.
    const authRes = await authenticateWithDetails(
      new Request(`${base}/api/posts`, {
        headers: {
          Authorization: `Bearer ${secret}`,
          "Cf-Access-Jwt-Assertion": "bogus.jwt.token",
        },
      }),
      env as AppEnv,
      getConfig(env as AppEnv),
    );
    expect(authRes).toBeNull();
  });

  it("does not renew expired app_tokens, rejects cloudflare_access_oauth POSTs, and surfaces missing EMAIL_CREDENTIAL_KEY as 400", async () => {
    // 1. Expired app_token cannot renew past expiresAt.
    let now = 1_700_000_000_000;
    const registry = createDefaultAuthRegistry({
      credentialSecret: btoa("0123456789abcdef0123456789abcdef"),
    });
    const service = new AgentLifecycleService(env.DB, registry);
    const { connection, presentedSecret } = await service.connect({
      humanId: "Publisher@Example.com",
      humanEmail: "Publisher@Example.com",
      agentId: CODEX_CLIENT,
      authMethod: "app_token",
      ttlMs: 1000,
      now,
    });
    expect(connection.human_id).toBe("publisher@example.com");
    expect(presentedSecret).toMatch(/^lta_/);

    now += 1000; // exact expiry
    const expiredAuth = await service.authenticateBySecret(presentedSecret ?? "", { now });
    expect(expiredAuth).toMatchObject({ ok: false, reason: "expired" });

    // 2. HTTP POST /api/agents rejects cloudflare_access_oauth null-secret creation cleanly.
    const ownerHeaders = {
      ...(await adminAuth(OWNER)),
      "content-type": "application/json",
    };
    const oauthCreate = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CLAUDE_CLIENT, auth_method: "cloudflare_access_oauth" }),
    });
    expect(oauthCreate.status).toBe(400);

    // 3. Missing EMAIL_CREDENTIAL_KEY throws HTTP 400 bad_request instead of unhandled 500.
    const noKeyRegistry = createDefaultAuthRegistry({ credentialSecret: undefined });
    const noKeyService = new AgentLifecycleService(env.DB, noKeyRegistry);
    await expect(
      noKeyService.connect({
        humanId: "publisher@example.com",
        humanEmail: "publisher@example.com",
        agentId: CURSOR_CLIENT,
        authMethod: "app_token",
      }),
    ).rejects.toMatchObject({ status: 400, code: "bad_request" });
  });

  it("blocks revoked OAuth/dev agent identities on MCP, enforces defaults on un-registered non-Claude agents, and gates MCP read methods", async () => {
    const ownerHeaders = {
      ...(await adminAuth(OWNER)),
      "content-type": "application/json",
    };

    // Connect and then immediately revoke Codex so a revoked DB row exists.
    const connectCodex = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CODEX_CLIENT }),
    });
    const { connection } = (await readJson(connectCodex)) as { connection: { id: string } };
    await SELF.fetch(`${base}/api/agents/${connection.id}`, {
      method: "DELETE",
      headers: await adminAuth(OWNER),
    });

    // Using human dev/OAuth session with Lettre-Client: codex or ?agent=codex is blocked now.
    const codexViaHeader = await adminAuth({ email: OWNER.email, client: CODEX_CLIENT });
    const blockedHeaderMcp = await callMcpRpc(codexViaHeader, "tools/list", {});
    expect(blockedHeaderMcp.status).toBe(401);

    const plainHuman = await adminAuth({ email: OWNER.email });
    const blockedQueryMcp = await callMcpRpc(
      plainHuman,
      "tools/list",
      {},
      `?agent=${CODEX_CLIENT}`,
    );
    expect(blockedQueryMcp.status).toBe(401);

    // Passing ?agent=editor fails loudly rather than silently attributing/promoting to editor.
    const editorSpoofMcp = await callMcpRpc(
      plainHuman,
      "tools/list",
      {},
      `?agent=${EDITOR_CLIENT}`,
    );
    expect(editorSpoofMcp.status).toBe(403);

    // Unregistered non-Claude agent (OpenCode) obeys global DEFAULT_AGENT_PERMISSIONS (schedule_send: false).
    const opencodeHeaders = await adminAuth({ email: OWNER.email, client: OPENCODE_CLIENT });
    const opencodeDenied = await callMcpRpc(opencodeHeaders, "tools/call", {
      name: "schedule_send",
      arguments: { id: "nonexistent" },
    });
    expect((await readJson(opencodeDenied)).result.content[0].text).toContain("HTTP 403 forbidden");

    // Disable read globally: Cursor (app_token) gets 403 on resources/list, resources/read, and tools/list.
    const connectCursor = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CURSOR_CLIENT }),
    });
    const cursorData = (await readJson(connectCursor)) as { secret: string };
    await SELF.fetch(`${base}/api/agents/permissions/global`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ read: false }),
    });

    const cursorBearer = { Authorization: `Bearer ${cursorData.secret}` };
    expect((await callMcpRpc(cursorBearer, "tools/list", {})).status).toBe(403);
    expect((await callMcpRpc(cursorBearer, "resources/list", {})).status).toBe(403);
    expect(
      (await callMcpRpc(cursorBearer, "resources/read", { uri: "lettre://spec" })).status,
    ).toBe(403);
  });

  it("applies centralized Issue #8 AccountStatusProvider ceiling across HTTP routes and MCP", async () => {
    const ownerHeaders = {
      ...(await adminAuth(OWNER)),
      "content-type": "application/json",
    };
    const connectCodex = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CODEX_CLIENT }),
    });
    const codexData = (await readJson(connectCodex)) as { secret: string };

    // Account ceiling blocks draft_write and schedule_send even though global default has draft_write: true.
    setAccountStatusProvider(async (humanId) => {
      expect(humanId).toBe("publisher@example.com");
      return {
        active: true,
        humanCeiling: {
          ...FULL_HUMAN_PERMISSIONS,
          draft_write: false,
          schedule_send: false,
        },
      };
    });

    const restDraft = await SELF.fetch(`${base}/api/posts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${codexData.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ subject: "Blocked by Ceiling" }),
    });
    expect(restDraft.status).toBe(403);

    // Suspended account locks out active agent tokens immediately.
    setAccountStatusProvider(async () => ({ active: false, suspended: true }));
    const suspendedMcp = await callMcpRpc(
      { Authorization: `Bearer ${codexData.secret}` },
      "tools/list",
      {},
    );
    expect(suspendedMcp.status).toBe(401);
  });

  it("blocks /api/agents* via lettre_api_read and rejects non-editor human JWT sessions across agent-management routes", async () => {
    const editorHeaders = await adminAuth(OWNER);
    const connectCodex = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: { ...editorHeaders, "content-type": "application/json" },
      body: JSON.stringify({ agent_id: CODEX_CLIENT }),
    });
    expect(connectCodex.status).toBe(201);
    const { connection } = (await readJson(connectCodex)) as { connection: { id: string } };

    // Unbound OAuth/dev MCP callers (Claude default or explicit Lettre-Client) cannot read /api/agents*.
    for (const mcpHeaders of [
      await adminAuth({ email: OWNER.email }),
      await adminAuth({ email: OWNER.email, client: CLAUDE_CLIENT }),
      await adminAuth({ email: OWNER.email, client: OPENCODE_CLIENT }),
    ]) {
      for (const path of [
        "/api/agents",
        "/api/agents/activity",
        "/api/agents/activity/export",
        "/api/agents/activity?agent_id=codex",
      ]) {
        const res = await callMcpRpc(mcpHeaders, "tools/call", {
          name: "lettre_api_read",
          arguments: { path },
        });
        const rpc = await readJson(res);
        expect(rpc.result.isError, `Expected denial for ${path}`).toBe(true);
        expect(rpc.result.content[0].text).toContain("isn't a route this reads");
      }

      // Existing Claude read compatibility outside /api/agents* remains intact.
      const settingsRes = await callMcpRpc(mcpHeaders, "tools/call", {
        name: "lettre_api_read",
        arguments: { path: "/api/settings" },
      });
      expect((await readJson(settingsRes)).result.isError).toBe(false);
    }

    // Human dev/OAuth tokens identifying as any non-editor client are blocked from all /api/agents* routes.
    for (const client of [CLAUDE_CLIENT, CODEX_CLIENT, CURSOR_CLIENT, OPENCODE_CLIENT, "cli"]) {
      const agentClientHeaders = await adminAuth({ email: OWNER.email, client });
      const getAgents = await SELF.fetch(`${base}/api/agents`, { headers: agentClientHeaders });
      expect(getAgents.status).toBe(403);

      const getActivity = await SELF.fetch(`${base}/api/agents/activity`, {
        headers: agentClientHeaders,
      });
      expect(getActivity.status).toBe(403);

      const exportActivity = await SELF.fetch(`${base}/api/agents/activity/export`, {
        headers: agentClientHeaders,
      });
      expect(exportActivity.status).toBe(403);

      const postAgent = await SELF.fetch(`${base}/api/agents`, {
        method: "POST",
        headers: { ...agentClientHeaders, "content-type": "application/json" },
        body: JSON.stringify({ agent_id: CURSOR_CLIENT }),
      });
      expect(postAgent.status).toBe(403);

      const putGlobal = await SELF.fetch(`${base}/api/agents/permissions/global`, {
        method: "PUT",
        headers: { ...agentClientHeaders, "content-type": "application/json" },
        body: JSON.stringify({ schedule_send: true }),
      });
      expect(putGlobal.status).toBe(403);

      const putOverride = await SELF.fetch(`${base}/api/agents/${connection.id}/permissions`, {
        method: "PUT",
        headers: { ...agentClientHeaders, "content-type": "application/json" },
        body: JSON.stringify({ schedule_send: true }),
      });
      expect(putOverride.status).toBe(403);

      const rotateAgent = await SELF.fetch(`${base}/api/agents/${connection.id}/rotate`, {
        method: "POST",
        headers: agentClientHeaders,
      });
      expect(rotateAgent.status).toBe(403);

      const revokeAll = await SELF.fetch(`${base}/api/agents/revoke-all`, {
        method: "POST",
        headers: agentClientHeaders,
      });
      expect(revokeAll.status).toBe(403);

      const deleteAgent = await SELF.fetch(`${base}/api/agents/${connection.id}`, {
        method: "DELETE",
        headers: agentClientHeaders,
      });
      expect(deleteAgent.status).toBe(403);
    }

    // Legitimate human dashboard access (Lettre-Client: editor) still succeeds.
    expect((await SELF.fetch(`${base}/api/agents`, { headers: editorHeaders })).status).toBe(200);
  });

  it("logs each permission denial once across direct REST, MCP tools, and internal MCP sub-requests", async () => {
    const ownerHeaders = {
      ...(await adminAuth(OWNER)),
      "content-type": "application/json",
    };
    const connectCodex = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CODEX_CLIENT }),
    });
    const { secret } = (await readJson(connectCodex)) as { secret: string };
    const codexHeaders = new Headers({ Authorization: `Bearer ${secret}` });

    // 1. Direct REST denial records exactly one denied_permission entry.
    const restDenied = await SELF.fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ publication_name: "Denied" }),
    });
    expect(restDenied.status).toBe(403);

    const restRows = await queryAgentActivity(env.DB, "publisher@example.com", {
      agent_id: CODEX_CLIENT,
      action: "PUT /api/settings",
    });
    expect(restRows).toHaveLength(1);
    expect(restRows[0]?.outcome).toBe("denied_permission");

    // 2. MCP tool denial records exactly one denied_permission entry.
    await callMcpRpc({ Authorization: `Bearer ${secret}` }, "tools/call", {
      name: "schedule_send",
      arguments: { id: "missing-post" },
    });
    const mcpRows = await queryAgentActivity(env.DB, "publisher@example.com", {
      agent_id: CODEX_CLIENT,
      action: "schedule_send",
    });
    expect(mcpRows).toHaveLength(1);
    expect(mcpRows[0]?.outcome).toBe("denied_permission");

    // 3. Internal MCP sub-request hitting enforceAgentRoutePermission still enforces 403
    // without writing an extra duplicate REST activity entry.
    const beforeCount = (
      await queryAgentActivity(env.DB, "publisher@example.com", { agent_id: CODEX_CLIENT })
    ).length;
    const router = createRouter(getConfig(env as AppEnv));
    const internalReq = pathRequest(new URL("/api/agents", base), base, codexHeaders, CODEX_CLIENT);
    const internalRes = await router.handle(internalReq, env as AppEnv, createExecutionContext());
    expect(internalRes.status).toBe(403);

    const afterCount = (
      await queryAgentActivity(env.DB, "publisher@example.com", { agent_id: CODEX_CLIENT })
    ).length;
    expect(afterCount).toBe(beforeCount);
  });

  it("fails closed on revoked dev_tokens (standalone and alongside Access headers) without admitting human fallback", async () => {
    const ownerHeaders = {
      ...(await adminAuth(OWNER)),
      "content-type": "application/json",
    };
    const connectDevCodex = await SELF.fetch(`${base}/api/agents`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agent_id: CODEX_CLIENT, auth_method: "dev_token" }),
    });
    expect(connectDevCodex.status).toBe(201);
    const { connection, secret: devAgentToken } = (await readJson(connectDevCodex)) as {
      connection: { id: string };
      secret: string;
    };

    // Agent-bound dev_token is never accepted as a bare human dev token, but authenticates when active.
    expect(await verifyDevToken(devAgentToken, DEV_SECRET)).toBeNull();
    expect(
      (
        await SELF.fetch(`${base}/api/settings`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${devAgentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ publication_name: "Blocked Scope" }),
        })
      ).status,
    ).toBe(403);

    // Revoking immediately rejects the dev_token on both REST and MCP (never falls back to human dev JWT).
    expect(
      (
        await SELF.fetch(`${base}/api/agents/${connection.id}`, {
          method: "DELETE",
          headers: await adminAuth(OWNER),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await SELF.fetch(`${base}/api/posts`, {
          headers: { Authorization: `Bearer ${devAgentToken}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (await callMcpRpc({ Authorization: `Bearer ${devAgentToken}` }, "tools/list", {})).status,
    ).toBe(401);

    // Mixed header with REAL valid Cf-Access-Jwt-Assertion also fails closed for both revoked dev_token
    // and revoked lta_ app_token, while still permitting legitimate Access / OAuth passthrough.
    const { vars, assertion } = await accessDeployment();
    const accessHeader = await assertion({ email: "publisher@example.com" });
    const accessEnv = { ...(env as AppEnv), ...vars } as unknown as AppEnv;
    const accessCfg = getConfig(accessEnv);

    expect(
      await authenticateWithDetails(
        new Request(`${base}/api/posts`, { headers: accessHeader }),
        accessEnv,
        accessCfg,
      ),
    ).toMatchObject({
      principal: { kind: "human", email: "publisher@example.com", via: "access" },
    });

    expect(
      await authenticateWithDetails(
        new Request(`${base}/api/posts`, {
          headers: { ...accessHeader, Authorization: "Bearer cf-edge-oauth-token" },
        }),
        accessEnv,
        accessCfg,
      ),
    ).toMatchObject({
      principal: { kind: "human", email: "publisher@example.com", via: "access" },
    });

    expect(
      await authenticateWithDetails(
        new Request(`${base}/api/posts`, {
          headers: { ...accessHeader, Authorization: `Bearer ${devAgentToken}` },
        }),
        accessEnv,
        accessCfg,
      ),
    ).toBeNull();

    // Legitimate non-agent human dev tokens still authenticate cleanly.
    const humanHeaders = await adminAuth(OWNER);
    expect((await SELF.fetch(`${base}/api/whoami`, { headers: humanHeaders })).status).toBe(200);
  });

  it("neutralizes spreadsheet formula prefixes in exported CSV activity cells while preserving numeric fields", async () => {
    const payloads = [
      "=CMD('calc')",
      "+1+1",
      "-2+3",
      "@SUM(A1:A2)",
      "\t=1+1",
      "\r=1+1",
      '  =HYPERLINK("http://evil")',
    ];
    for (const [idx, summary] of payloads.entries()) {
      await recordAgentActivity(env.DB, {
        at: 1_700_000_000_000 + idx,
        humanId: "csv-user@example.com",
        agentId: CODEX_CLIENT,
        connectionId: null,
        action: idx === 0 ? "=cmd_action" : "save_draft",
        resource: "draft_write",
        targetId: idx === 1 ? "+target" : "p_1",
        outcome: "allowed",
        summary,
      });
    }

    const csv = await exportAgentActivityCsv(env.DB, "csv-user@example.com");
    expect(csv).toContain("'=cmd_action");
    expect(csv).toContain("'+target");
    expect(csv).toContain("'=CMD('calc')");
    expect(csv).toContain("'+1+1");
    expect(csv).toContain("'-2+3");
    expect(csv).toContain("'@SUM(A1:A2)");
    expect(csv).toContain("'\t=1+1");
    expect(csv).toContain('"\'\r=1+1"');
    expect(csv).toContain('"\'  =HYPERLINK(""http://evil"")"');
  });
});
