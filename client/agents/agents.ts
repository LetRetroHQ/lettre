// Coding agents view (#/agents): manage global default permissions, connect or disconnect
// coding agents (Claude, Codex, Cursor, OpenCode, MCP Inspector), customize per-agent
// overrides, rotate/revoke credentials, and filter or export recent agent activity.

import {
  AGENT_ACTIVITY_OUTCOMES,
  AGENT_PERMISSION_SCOPES,
  type AgentActivityEntry,
  type AgentActivityOutcome,
  type AgentConnectionView,
  type AgentPermissionScope,
  type AgentPermissions,
  agentDisplayName,
  type KnownAgentDefinition,
} from "../../shared/agents";
import { api, apiFile, describeError } from "../api";
import { setTitle } from "../lifecycle";
import { copyButton, wireCopy } from "../ui/copy";
import { $ } from "../ui/dom";
import { type Html, html, setHtml } from "../ui/html";
import { icon } from "../ui/icons";
import { toast } from "../ui/widgets";

interface AgentsListResponse {
  human_id: string;
  agents: KnownAgentDefinition[];
  global_permissions: AgentPermissions;
  connections: AgentConnectionView[];
}

interface ConnectAgentResponse {
  connection: AgentConnectionView;
  secret: string | null;
  rotated?: boolean;
}

interface ActivityResponse {
  activity: AgentActivityEntry[];
}

const SCOPE_LABELS: Record<AgentPermissionScope, { title: string; detail: string }> = {
  read: {
    title: "Read publication data",
    detail: "Search and inspect posts, sends, subscribers, settings, and API docs.",
  },
  draft_write: {
    title: "Create and edit drafts",
    detail: "Save drafts, update slugs/listings, and delete unpublished drafts.",
  },
  schedule_send: {
    title: "Test and schedule sends",
    detail: "Send test emails, schedule, reschedule, cancel, and resolve sends.",
  },
  subscriber_manage: {
    title: "Manage subscribers",
    detail: "Add, import (with attestation), unsubscribe, block, or lift suppressions.",
  },
  settings_template: {
    title: "Update settings and template",
    detail: "Modify publication identity, notifications, template, and test channels.",
  },
};

const OUTCOME_LABELS: Record<AgentActivityOutcome, { label: string; tone: string }> = {
  allowed: { label: "Allowed", tone: "ok" },
  denied_permission: { label: "Permission denied", tone: "danger" },
  refused: { label: "Refused", tone: "warn" },
  error: { label: "Error", tone: "danger" },
};

function configSnippet(agentId: string, origin: string, secret: string): string {
  const mcpUrl = `${origin}/api/mcp`;
  switch (agentId) {
    case "codex":
      return [
        "[mcp_servers.lettre]",
        `url = "${mcpUrl}"`,
        `bearer_token_env_var = "LETTRE_AGENT_TOKEN"`,
        "",
        `# export LETTRE_AGENT_TOKEN="${secret}"`,
      ].join("\n");
    case "cursor":
      return JSON.stringify(
        {
          mcpServers: {
            lettre: {
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${secret}`,
                "Lettre-Client": "cursor",
              },
            },
          },
        },
        null,
        2,
      );
    case "opencode":
      return JSON.stringify(
        {
          mcp: {
            lettre: {
              type: "remote",
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${secret}`,
                "Lettre-Client": "opencode",
              },
            },
          },
        },
        null,
        2,
      );
    case "mcp-inspector":
      return [
        "# Testing client — use Proxy Mode (Direct Mode is blocked by browser CORS/CSRF):",
        `npx @modelcontextprotocol/inspector`,
        `# Transport: Streamable HTTP | URL: ${mcpUrl}`,
        `# Header: Authorization: Bearer ${secret}`,
      ].join("\n");
    default:
      return [`URL: ${mcpUrl}?agent=${agentId}`, `Authorization: Bearer ${secret}`].join("\n");
  }
}

function statusPill(conn: AgentConnectionView | undefined): Html {
  if (!conn) {
    return html`<span class="set-pill">Not connected</span>`;
  }
  if (conn.status === "active") {
    return html`<span class="set-pill ok">Connected</span>`;
  }
  if (conn.status === "reauth_required") {
    return html`<span class="set-pill warn">Re-auth required</span>`;
  }
  if (conn.status === "expired") {
    return html`<span class="set-pill warn">Expired</span>`;
  }
  return html`<span class="set-pill danger">Revoked</span>`;
}

function formatTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleString();
  } catch {
    return String(epochMs);
  }
}

function parseLocalDateStart(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) {
    return undefined;
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0).getTime();
}

function parseLocalDateEnd(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) {
    return undefined;
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime();
}

function currentActivityQuery(root: HTMLElement): URLSearchParams {
  const params = new URLSearchParams();
  const agent = (root.querySelector<HTMLSelectElement>("#actFilterAgent")?.value ?? "").trim();
  const action = (root.querySelector<HTMLInputElement>("#actFilterAction")?.value ?? "").trim();
  const outcome = (root.querySelector<HTMLSelectElement>("#actFilterOutcome")?.value ?? "").trim();
  const fromDate = (root.querySelector<HTMLInputElement>("#actFilterFrom")?.value ?? "").trim();
  const toDate = (root.querySelector<HTMLInputElement>("#actFilterTo")?.value ?? "").trim();

  if (agent) {
    params.set("agent_id", agent);
  }
  if (action) {
    params.set("action", action);
  }
  if (outcome) {
    params.set("outcome", outcome);
  }
  if (fromDate) {
    const parsed = parseLocalDateStart(fromDate);
    if (parsed !== undefined && Number.isFinite(parsed)) {
      params.set("from_at", String(parsed));
    }
  }
  if (toDate) {
    const parsed = parseLocalDateEnd(toDate);
    if (parsed !== undefined && Number.isFinite(parsed)) {
      params.set("to_at", String(parsed));
    }
  }
  return params;
}

function displayAgentsList(state: AgentsListResponse): KnownAgentDefinition[] {
  const knownIds = new Set(state.agents.map((a) => a.id));
  const customAgents: KnownAgentDefinition[] = state.connections
    .filter((conn) => !knownIds.has(conn.agent_id))
    .map((conn) => ({
      id: conn.agent_id,
      displayName: conn.display_name,
      role: conn.role,
      supportsMcp: true,
      supportsCli: true,
      setupModes: ["manual"],
      supportedAuthMethods: [conn.auth_method],
    }));
  return [...state.agents, ...customAgents];
}

export async function renderAgents(root: HTMLElement, signal: AbortSignal): Promise<void> {
  setTitle(signal, "Coding agents");
  setHtml(
    root,
    html`<div class="settings agents-page">
      <div class="page-head">
        <h1>Coding agents</h1>
        <p class="set-lede set-page-lede">Connect Claude, OpenAI Codex, Cursor, OpenCode, or MCP Inspector through the shared <code>/api/mcp</code> endpoint. Manage global defaults, per-agent overrides, backend-managed credentials, and audited agent activity.</p>
      </div>
      <div id="agentsContent" class="muted" aria-live="polite">Loading…</div>
    </div>`,
  );

  const container = $("#agentsContent", root);
  let state: AgentsListResponse;
  let activity: AgentActivityEntry[] = [];
  let revealedSecret: { agentId: string; displayName: string; secret: string } | null = null;
  const editingOverrides = new Set<string>();

  async function loadAll(): Promise<void> {
    const params = currentActivityQuery(container);
    params.set("limit", "50");
    const [agentsRes, actRes] = await Promise.all([
      api<AgentsListResponse>("/api/agents", { signal }),
      api<ActivityResponse>(`/api/agents/activity?${params.toString()}`, { signal }),
    ]);
    state = agentsRes;
    activity = actRes.activity;
  }

  try {
    await loadAll();
  } catch (err) {
    container.textContent = describeError(err);
    return;
  }
  if (signal.aborted) {
    return;
  }

  function renderGlobalSection(): Html {
    return html`<section class="set-card set-card-pad agents-section" aria-label="Global agent permissions">
      <div class="agents-head-row">
        <div>
          <h2>Global agent permissions</h2>
          <p class="muted">New connections inherit these defaults. Updating them immediately updates every agent still set to inherit globals.</p>
        </div>
        <button type="button" class="danger" id="agentsRevokeAll">Revoke all connections</button>
      </div>
      <form id="globalPermsForm" class="agents-perm-grid">
        ${AGENT_PERMISSION_SCOPES.map((scope) => {
          const info = SCOPE_LABELS[scope];
          const checked = state.global_permissions[scope];
          return html`<label class="agents-perm-item">
            <input type="checkbox" name="${scope}" ${checked ? "checked" : ""}>
            <span>
              <strong>${info.title}</strong>
              <span class="muted">${info.detail}</span>
            </span>
          </label>`;
        })}
        <div class="agents-perm-actions">
          <button type="submit" class="primary">Save global defaults</button>
        </div>
      </form>
    </section>`;
  }

  function renderSecretBanner(): Html {
    if (!revealedSecret) {
      return html``;
    }
    const snippet = configSnippet(revealedSecret.agentId, location.origin, revealedSecret.secret);
    return html`<section class="set-card set-card-pad agents-secret-banner" role="status" aria-live="polite">
      <div class="agents-head-row">
        <div>
          <strong>Credential ready for ${revealedSecret.displayName}</strong>
          <p class="muted">Copy this backend-managed secret now. Lettre encrypts and digests it on the server and never shows it again.</p>
        </div>
        <button type="button" id="dismissSecretBtn">Dismiss</button>
      </div>
      <div class="agents-secret-row">
        <code class="mono">${revealedSecret.secret}</code>
        ${copyButton(revealedSecret.secret, "Copy secret token")}
      </div>
      <pre class="agents-snippet"><code>${snippet}</code></pre>
      <div class="agents-snippet-foot">${copyButton(snippet, "Copy client configuration")}</div>
    </section>`;
  }

  function renderAgentCard(agent: KnownAgentDefinition): Html {
    const conn = state.connections.find((c) => c.agent_id === agent.id);
    const isEditing = conn ? editingOverrides.has(conn.id) : false;
    const isTesting = agent.role === "testing_client";
    const enabledScopes = conn
      ? AGENT_PERMISSION_SCOPES.filter((s) => conn.permissions.effective[s]).map(
          (s) => SCOPE_LABELS[s].title,
        )
      : [];

    return html`<article class="set-card set-card-pad agents-card" data-agent-id="${agent.id}">
      <div class="agents-card-head">
        <div>
          <div class="agents-title-line">
            <h3>${agent.displayName}</h3>
            <span class="set-pill">${isTesting ? "Testing client" : "Coding agent"}</span>
            ${statusPill(conn)}
          </div>
          <p class="muted">
            ${
              isTesting
                ? "Supported in Proxy Mode via /api/mcp. Direct Mode is intentionally blocked by same-origin CSRF checks."
                : `Shared MCP endpoint: /api/mcp${agent.supportsCli ? " · Also supports CLI access" : ""}`
            }
          </p>
        </div>
        <div class="agents-card-actions">
          ${
            conn
              ? html`<button type="button" data-act="toggle-perms" data-conn-id="${conn.id}">${isEditing ? "Hide permissions" : "Permissions"}</button>
                  <button type="button" data-act="rotate" data-conn-id="${conn.id}">Rotate secret</button>
                  <button type="button" class="danger" data-act="disconnect" data-conn-id="${conn.id}">Disconnect</button>`
              : html`<button type="button" class="primary" data-act="connect" data-agent-id="${agent.id}">Connect</button>`
          }
        </div>
      </div>
      ${
        conn
          ? html`<div class="agents-conn-meta muted">
              <span>Policy: <strong>${conn.permissions.source === "agent_override" ? "Custom override" : "Inheriting global defaults"}</strong></span>
              <span>Active scopes: ${enabledScopes.length ? enabledScopes.join(", ") : "None"}</span>
              <span>Last used: ${conn.last_used_at ? formatTime(conn.last_used_at) : "Never"}</span>
            </div>`
          : null
      }
      ${
        conn && isEditing
          ? html`<form class="agents-override-form" data-conn-id="${conn.id}">
              <div class="agents-override-grid">
                ${AGENT_PERMISSION_SCOPES.map((scope) => {
                  const info = SCOPE_LABELS[scope];
                  const val = conn.permissions.effective[scope];
                  return html`<label class="agents-perm-item">
                    <input type="checkbox" name="${scope}" ${val ? "checked" : ""}>
                    <span>
                      <strong>${info.title}</strong>
                      <span class="muted">${info.detail}</span>
                    </span>
                  </label>`;
                })}
              </div>
              <div class="agents-perm-actions">
                <button type="submit" class="primary">Save override</button>
                ${
                  conn.permissions.source === "agent_override"
                    ? html`<button type="button" data-act="reset-inherit" data-conn-id="${conn.id}">Inherit global defaults</button>`
                    : null
                }
              </div>
            </form>`
          : null
      }
    </article>`;
  }

  function renderActivitySection(): Html {
    const prevAgent = (
      container.querySelector<HTMLSelectElement>("#actFilterAgent")?.value ?? ""
    ).trim();
    const prevAction = (
      container.querySelector<HTMLInputElement>("#actFilterAction")?.value ?? ""
    ).trim();
    const prevOutcome = (
      container.querySelector<HTMLSelectElement>("#actFilterOutcome")?.value ?? ""
    ).trim();
    const prevFrom = (
      container.querySelector<HTMLInputElement>("#actFilterFrom")?.value ?? ""
    ).trim();
    const prevTo = (container.querySelector<HTMLInputElement>("#actFilterTo")?.value ?? "").trim();

    return html`<section class="set-card set-card-pad agents-section" aria-label="Agent activity history">
      <div class="agents-head-row">
        <div>
          <h2>Recent agent activity</h2>
          <p class="muted">Every audited MCP tool call and permission check, scrubbed of subscriber PII and secrets.</p>
        </div>
        <div class="agents-export-acts">
          <button type="button" id="exportCsvBtn">${icon("article")} Export CSV</button>
          <button type="button" id="exportJsonBtn">${icon("code")} Export JSON</button>
        </div>
      </div>

      <form id="activityFilterForm" class="agents-filter-bar">
        <label>
          <span>Agent</span>
          <select id="actFilterAgent">
            <option value="">All agents</option>
            ${state.agents.map(
              (a) =>
                html`<option value="${a.id}" ${prevAgent === a.id ? "selected" : ""}>${a.displayName}</option>`,
            )}
          </select>
        </label>
        <label>
          <span>Action</span>
          <input id="actFilterAction" type="text" placeholder="e.g. save_draft" value="${prevAction}">
        </label>
        <label>
          <span>Outcome</span>
          <select id="actFilterOutcome">
            <option value="">All outcomes</option>
            ${AGENT_ACTIVITY_OUTCOMES.map(
              (o) =>
                html`<option value="${o}" ${prevOutcome === o ? "selected" : ""}>${OUTCOME_LABELS[o].label}</option>`,
            )}
          </select>
        </label>
        <label>
          <span>From</span>
          <input id="actFilterFrom" type="date" value="${prevFrom}">
        </label>
        <label>
          <span>To</span>
          <input id="actFilterTo" type="date" value="${prevTo}">
        </label>
        <div class="agents-filter-submit">
          <button type="submit">Apply filters</button>
        </div>
      </form>

      ${
        activity.length === 0
          ? html`<p class="muted">No matching agent activity recorded yet.</p>`
          : html`<div class="agents-table-wrap">
              <table class="agents-activity-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Agent</th>
                    <th>Action</th>
                    <th>Scope / Target</th>
                    <th>Outcome</th>
                    <th>Summary</th>
                  </tr>
                </thead>
                <tbody>
                  ${activity.map((entry) => {
                    const outInfo = OUTCOME_LABELS[entry.outcome];
                    return html`<tr>
                      <td>${formatTime(entry.at)}</td>
                      <td>${agentDisplayName(entry.agent_id)}</td>
                      <td><code>${entry.action}</code></td>
                      <td><code>${[entry.resource, entry.target_id].filter(Boolean).join(" · ") || "—"}</code></td>
                      <td><span class="set-pill ${outInfo.tone}">${outInfo.label}</span></td>
                      <td>${entry.summary ?? "—"}</td>
                    </tr>`;
                  })}
                </tbody>
              </table>
            </div>`
      }
    </section>`;
  }

  async function downloadExport(format: "csv" | "json"): Promise<void> {
    const params = currentActivityQuery(container);
    params.set("format", format);
    const { text, filename } = await apiFile(`/api/agents/activity/export?${params.toString()}`, {
      signal,
    });
    const blob = new Blob([text], {
      type: format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename ?? `agent-activity.${format}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function paint(): void {
    const visibleAgents = displayAgentsList(state);
    setHtml(
      container,
      html`
        ${renderSecretBanner()}
        ${renderGlobalSection()}
        <section class="agents-section" aria-label="Agent connections">
          <div class="set-sec-head"><h2 class="set-sec-title">Connections</h2><span class="set-rule"></span></div>
          ${visibleAgents.map(renderAgentCard)}
        </section>
        ${renderActivitySection()}
      `,
    );
    wireCopy(container);
    bindEvents();
  }

  function bindEvents(): void {
    const dismissBtn = container.querySelector<HTMLButtonElement>("#dismissSecretBtn");
    dismissBtn?.addEventListener(
      "click",
      () => {
        revealedSecret = null;
        paint();
      },
      { signal },
    );

    const globalForm = container.querySelector<HTMLFormElement>("#globalPermsForm");
    globalForm?.addEventListener(
      "submit",
      async (e) => {
        e.preventDefault();
        const patch: Partial<AgentPermissions> = {};
        for (const scope of AGENT_PERMISSION_SCOPES) {
          const box = globalForm.querySelector<HTMLInputElement>(`input[name="${scope}"]`);
          patch[scope] = Boolean(box?.checked);
        }
        try {
          await api("/api/agents/permissions/global", { method: "PUT", json: patch });
          await loadAll();
          paint();
          toast("Global agent permissions updated.");
        } catch (err) {
          toast(describeError(err));
        }
      },
      { signal },
    );

    container.querySelector<HTMLButtonElement>("#agentsRevokeAll")?.addEventListener(
      "click",
      async () => {
        try {
          const res = await api<{ revoked_count: number }>("/api/agents/revoke-all", {
            method: "POST",
          });
          revealedSecret = null;
          editingOverrides.clear();
          await loadAll();
          paint();
          toast(`Revoked ${res.revoked_count} active agent connection(s).`);
        } catch (err) {
          toast(describeError(err));
        }
      },
      { signal },
    );

    container.querySelector<HTMLFormElement>("#activityFilterForm")?.addEventListener(
      "submit",
      async (e) => {
        e.preventDefault();
        try {
          const params = currentActivityQuery(container);
          params.set("limit", "50");
          const actRes = await api<ActivityResponse>(`/api/agents/activity?${params.toString()}`, {
            signal,
          });
          activity = actRes.activity;
          paint();
        } catch (err) {
          toast(describeError(err));
        }
      },
      { signal },
    );

    container.querySelector<HTMLButtonElement>("#exportCsvBtn")?.addEventListener(
      "click",
      async () => {
        try {
          await downloadExport("csv");
        } catch (err) {
          toast(describeError(err));
        }
      },
      { signal },
    );

    container.querySelector<HTMLButtonElement>("#exportJsonBtn")?.addEventListener(
      "click",
      async () => {
        try {
          await downloadExport("json");
        } catch (err) {
          toast(describeError(err));
        }
      },
      { signal },
    );

    for (const btn of container.querySelectorAll<HTMLButtonElement>("button[data-act]")) {
      btn.addEventListener(
        "click",
        async () => {
          const act = btn.dataset.act;
          const agentId = btn.dataset.agentId;
          const connId = btn.dataset.connId;
          try {
            if (act === "connect" && agentId) {
              const res = await api<ConnectAgentResponse>("/api/agents", {
                method: "POST",
                json: { agent_id: agentId, auth_method: "app_token" },
              });
              revealedSecret = res.secret
                ? {
                    agentId: res.connection.agent_id,
                    displayName: res.connection.display_name,
                    secret: res.secret,
                  }
                : null;
              await loadAll();
              paint();
              toast(`${res.connection.display_name} connected.`);
            } else if (act === "rotate" && connId) {
              const res = await api<ConnectAgentResponse>(`/api/agents/${connId}/rotate`, {
                method: "POST",
              });
              revealedSecret = res.secret
                ? {
                    agentId: res.connection.agent_id,
                    displayName: res.connection.display_name,
                    secret: res.secret,
                  }
                : null;
              await loadAll();
              paint();
              toast(`Rotated credential for ${res.connection.display_name}.`);
            } else if (act === "disconnect" && connId) {
              await api(`/api/agents/${connId}`, { method: "DELETE" });
              editingOverrides.delete(connId);
              if (revealedSecret) {
                const targetConn = state.connections.find((c) => c.id === connId);
                if (targetConn?.agent_id === revealedSecret.agentId) {
                  revealedSecret = null;
                }
              }
              await loadAll();
              paint();
              toast("Agent disconnected and credential revoked.");
            } else if (act === "toggle-perms" && connId) {
              if (editingOverrides.has(connId)) {
                editingOverrides.delete(connId);
              } else {
                editingOverrides.add(connId);
              }
              paint();
            } else if (act === "reset-inherit" && connId) {
              await api(`/api/agents/${connId}/permissions`, {
                method: "PUT",
                json: { inherit: true },
              });
              editingOverrides.delete(connId);
              await loadAll();
              paint();
              toast("Agent now inherits global defaults.");
            }
          } catch (err) {
            toast(describeError(err));
          }
        },
        { signal },
      );
    }

    for (const form of container.querySelectorAll<HTMLFormElement>("form.agents-override-form")) {
      form.addEventListener(
        "submit",
        async (e) => {
          e.preventDefault();
          const connId = form.dataset.connId;
          if (!connId) {
            return;
          }
          const conn = state.connections.find((c) => c.id === connId);
          const body: Record<string, boolean> = {};
          let diffCount = 0;
          for (const scope of AGENT_PERMISSION_SCOPES) {
            const box = form.querySelector<HTMLInputElement>(`input[name="${scope}"]`);
            const checked = Boolean(box?.checked);
            if (!conn || checked !== conn.permissions.globalDefaults[scope]) {
              body[scope] = checked;
              diffCount += 1;
            }
          }
          body.inherit = diffCount === 0;
          try {
            await api(`/api/agents/${connId}/permissions`, { method: "PUT", json: body });
            editingOverrides.delete(connId);
            await loadAll();
            paint();
            toast(
              diffCount === 0
                ? "Agent now inherits global defaults."
                : "Saved custom permissions for agent.",
            );
          } catch (err) {
            toast(describeError(err));
          }
        },
        { signal },
      );
    }
  }

  paint();
}
