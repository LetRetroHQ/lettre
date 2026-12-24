import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_AGENT_PERMISSIONS,
  FULL_HUMAN_PERMISSIONS,
  KNOWN_AGENTS,
} from "../../shared/agents";
import { unmount } from "../lifecycle";
import { app } from "../shell";
import { type FakeApi, fakeApi, jsonResponse } from "../test/support";
import { $, $$ } from "../ui/dom";
import { renderAgents } from "./agents";

let fake: FakeApi | undefined;

afterEach(() => {
  unmount();
  fake?.restore();
  fake = undefined;
});

async function flushUi(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 15));
}

describe("client/agents (#/agents view)", () => {
  it("renders global permissions, connects Codex with a copyable snippet, and updates filters", async () => {
    const connections: Array<{
      id: string;
      human_id: string;
      human_email: string | null;
      agent_id: string;
      display_name: string;
      role: string;
      auth_method: string;
      status: string;
      permissions: {
        effective: typeof DEFAULT_AGENT_PERMISSIONS;
        source: "global_default" | "agent_override";
        globalDefaults: typeof DEFAULT_AGENT_PERMISSIONS;
        override: Partial<typeof DEFAULT_AGENT_PERMISSIONS> | null;
        humanCeiling: typeof FULL_HUMAN_PERMISSIONS;
      };
      created_at: number;
      updated_at: number;
      last_used_at: number | null;
      credential_expires_at: number | null;
      revoked_at: number | null;
      revoked_reason: null;
    }> = [];

    let globals = { ...DEFAULT_AGENT_PERMISSIONS };

    fake = fakeApi([
      {
        method: "GET",
        path: "/api/agents",
        reply: () => ({
          human_id: "pub@example.com",
          agents: KNOWN_AGENTS,
          global_permissions: globals,
          connections,
        }),
      },
      {
        method: "GET",
        path: "/api/agents/activity",
        reply: ({ url }) => ({
          activity:
            url.searchParams.get("agent_id") === "codex"
              ? [
                  {
                    id: 1,
                    at: 1_700_000_000_000,
                    human_id: "pub@example.com",
                    agent_id: "codex",
                    connection_id: "c_1",
                    action: "save_draft",
                    resource: "draft_write",
                    target_id: "p_1",
                    outcome: "allowed",
                    refusal_code: null,
                    summary: "Saved draft",
                  },
                ]
              : [],
        }),
      },
      {
        method: "POST",
        path: "/api/agents",
        reply: () => {
          const conn = {
            id: "c_1",
            human_id: "pub@example.com",
            human_email: "pub@example.com",
            agent_id: "codex",
            display_name: "OpenAI Codex",
            role: "coding_agent",
            auth_method: "app_token",
            status: "active",
            permissions: {
              effective: globals,
              source: "global_default" as const,
              globalDefaults: globals,
              override: null,
              humanCeiling: FULL_HUMAN_PERMISSIONS,
            },
            created_at: 1,
            updated_at: 1,
            last_used_at: null,
            credential_expires_at: null,
            revoked_at: null,
            revoked_reason: null,
          };
          connections.push(conn);
          return jsonResponse({ connection: conn, secret: "lta_test_secret_123" }, 201);
        },
      },
      {
        method: "PUT",
        path: "/api/agents/permissions/global",
        reply: ({ json }) => {
          globals = { ...globals, ...(json() as Partial<typeof globals>) };
          return { global_permissions: globals };
        },
      },
    ]);

    const ac = new AbortController();
    await renderAgents(app, ac.signal);
    await flushUi();

    expect($("h1", app).textContent).toBe("Coding agents");
    expect($$(".agents-card", app)).toHaveLength(KNOWN_AGENTS.length);

    const connectCodexBtn = $<HTMLButtonElement>(
      'button[data-act="connect"][data-agent-id="codex"]',
      app,
    );
    connectCodexBtn.click();
    await flushUi();

    expect($(".agents-secret-banner", app).textContent).toContain("lta_test_secret_123");
    expect($(".agents-snippet", app).textContent).toContain("bearer_token_env_var");
    expect(fake.unhandled).toEqual([]);
  });

  it("renders custom connected agents, saves minimal override diffs, sends local date bounds, and exports via apiFile", async () => {
    const activityQueries: URL[] = [];
    const overridePayloads: unknown[] = [];
    const globals = { ...DEFAULT_AGENT_PERMISSIONS };
    const customConnection = {
      id: "c_custom",
      human_id: "pub@example.com",
      human_email: "pub@example.com",
      agent_id: "aider",
      display_name: "Aider CLI",
      role: "coding_agent",
      auth_method: "app_token",
      status: "active",
      permissions: {
        effective: globals,
        source: "global_default" as const,
        globalDefaults: globals,
        override: null,
        humanCeiling: FULL_HUMAN_PERMISSIONS,
      },
      created_at: 1,
      updated_at: 1,
      last_used_at: null,
      credential_expires_at: null,
      revoked_at: null,
      revoked_reason: null,
    };

    fake = fakeApi([
      {
        method: "GET",
        path: "/api/agents",
        reply: () => ({
          human_id: "pub@example.com",
          agents: KNOWN_AGENTS,
          global_permissions: globals,
          connections: [customConnection],
        }),
      },
      {
        method: "GET",
        path: "/api/agents/activity",
        reply: ({ url }) => {
          activityQueries.push(url);
          return { activity: [] };
        },
      },
      {
        method: "PUT",
        path: "/api/agents/c_custom/permissions",
        reply: ({ json }) => {
          overridePayloads.push(json());
          return { connection: customConnection };
        },
      },
      {
        method: "GET",
        path: "/api/agents/activity/export",
        reply: () =>
          new Response("agent_id,action\naider,save_draft\n", {
            status: 200,
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "content-disposition": 'attachment; filename="activity-custom.csv"',
            },
          }),
      },
    ]);

    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    let revokedUrl = "";
    URL.createObjectURL = () => "blob:mock-export";
    URL.revokeObjectURL = (url) => {
      revokedUrl = url;
    };

    try {
      const ac = new AbortController();
      await renderAgents(app, ac.signal);
      await flushUi();

      // Custom agent outside KNOWN_AGENTS still renders as a card and in filter select.
      expect($$(".agents-card", app)).toHaveLength(KNOWN_AGENTS.length + 1);
      expect($('.agents-card[data-agent-id="aider"]', app).textContent).toContain("Aider CLI");

      // Opening permissions and saving unchanged boxes sends inherit: true with no forced scope overrides.
      $<HTMLButtonElement>('button[data-act="toggle-perms"][data-conn-id="c_custom"]', app).click();
      await flushUi();
      const form = $<HTMLFormElement>('form.agents-override-form[data-conn-id="c_custom"]', app);
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      await flushUi();
      expect(overridePayloads[0]).toEqual({ inherit: true });

      // Changing one checkbox sends only the differing field plus inherit: false.
      $<HTMLButtonElement>('button[data-act="toggle-perms"][data-conn-id="c_custom"]', app).click();
      await flushUi();
      const form2 = $<HTMLFormElement>('form.agents-override-form[data-conn-id="c_custom"]', app);
      const schedBox = $<HTMLInputElement>('input[name="schedule_send"]', form2);
      schedBox.checked = true;
      form2.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      await flushUi();
      expect(overridePayloads[1]).toEqual({ inherit: false, schedule_send: true });

      // Local date filter uses local start/end timestamps matching Date(y, m-1, d, ...).
      $<HTMLInputElement>("#actFilterFrom", app).value = "2026-05-01";
      $<HTMLInputElement>("#actFilterTo", app).value = "2026-05-02";
      $<HTMLFormElement>("#activityFilterForm", app).dispatchEvent(
        new Event("submit", { cancelable: true, bubbles: true }),
      );
      await flushUi();
      const filterUrl = activityQueries.at(-1);
      expect(filterUrl?.searchParams.get("from_at")).toBe(
        String(new Date(2026, 4, 1, 0, 0, 0, 0).getTime()),
      );
      expect(filterUrl?.searchParams.get("to_at")).toBe(
        String(new Date(2026, 4, 2, 23, 59, 59, 999).getTime()),
      );

      // Export triggers authenticated apiFile request and cleans up object URL.
      $<HTMLButtonElement>("#exportCsvBtn", app).click();
      await flushUi();
      expect(fake.calls.some((c) => c.url.pathname === "/api/agents/activity/export")).toBe(true);
      expect(revokedUrl).toBe("blob:mock-export");
      expect(fake.unhandled).toEqual([]);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});
