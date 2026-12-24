# Connect coding agents

Lettre exposes one stateless MCP server at `/api/mcp` and a companion CLI (`@letretro/lettre-cli`) for any compatible coding agent, including **Claude**, **OpenAI Codex**, **Cursor**, **OpenCode**, and **MCP Inspector** as a testing client.

Every action an agent performs is attributed separately to the human account and the connected agent (`codex`, `cursor`, `opencode`, `claude`, `claude-code`, or `mcp-inspector`), governed by server-side permissions, and recorded in the audit log. Dashboard logins and logouts never drop connected agents, and disconnecting an agent or revoking access takes effect immediately.

## 1. Connect from the dashboard

Open **Coding agents** in the dashboard under **Agents**:

1. Review **Global agent permissions** (`read`, `draft_write`, `schedule_send`, `subscriber_manage`, `settings_template`) and click **Save global defaults**. New connections inherit these defaults automatically.
1. Next to the agent you want to pair (**OpenAI Codex**, **Cursor**, **OpenCode**, **Claude**, **Claude Code**, or **MCP Inspector**), select **Connect**.
1. Copy the generated backend-managed secret token (`lta_...`) or ready-to-use config snippet right away. Lettre stores only an encrypted copy and SHA-256 digest and will not display that secret again.
1. Optionally select **Permissions** on any active connection to set custom overrides without affecting other agents, or click **Inherit global defaults** to revert.

To cut off an agent immediately, select **Disconnect** on that agent (or **Revoke all connections** across your whole account). Disconnecting wipes the stored credential at once; subsequent calls fail immediately.

## 2. Client setup and transport notes

### Claude (Claude Desktop, claude.ai, Claude Code)

- Works with remote custom connectors via **Managed OAuth** (Cloudflare Access) or a backend-managed connection token. See [Connect Claude](08-connect-claude.md) for the OAuth connector workflow and `lettre login` setup.

### OpenAI Codex

Codex connects over Streamable HTTP (`/api/mcp`) with a bearer token environment variable (`bearer_token_env_var`) or Cloudflare Access OAuth where configured. In `~/.codex/config.toml` (user-level config, never committed to git):

```toml
[mcp_servers.lettre]
url = "https://newsletter.example.com/api/mcp"
bearer_token_env_var = "LETTRE_AGENT_TOKEN"
```

Export `LETTRE_AGENT_TOKEN` in your local shell environment (`export LETTRE_AGENT_TOKEN="lta_..."`), or use `lettre api --client codex ...` from terminal sessions after `lettre login`.

### Cursor

Cursor supports remote Streamable HTTP MCP servers with custom headers in `~/.cursor/mcp.json` (or an ignored workspace `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "lettre": {
      "url": "https://newsletter.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer lta_...",
        "Lettre-Client": "cursor"
      }
    }
  }
}
```

Note on origins and OAuth: Cursor desktop/IDE processes invoke MCP tools directly without browser `Sec-Fetch-Site` headers. When deploying behind Cloudflare Access in front of the edge, verify whether your Access application allows bearer-authenticated MCP calls or requires Cloudflare Access OAuth browser sign-in first.

### OpenCode

OpenCode supports remote MCP servers in `opencode.json`:

```json
{
  "mcp": {
    "lettre": {
      "type": "remote",
      "url": "https://newsletter.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer lta_...",
        "Lettre-Client": "opencode"
      }
    }
  }
}
```

### MCP Inspector (testing client)

MCP Inspector is a developer testing client rather than a coding agent.

- **Proxy Mode (supported):** Run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP targeting `https://newsletter.example.com/api/mcp` (or `http://localhost:8787/api/mcp` locally), and pass `Authorization: Bearer <token>`. Proxy Mode relays requests server-side without cross-site browser headers.
- **Direct Mode (blocked by design):** Browser-direct requests from `localhost:6274` send `Sec-Fetch-Site: cross-site` and cross-origin `OPTIONS` preflights, which Lettre's admin CSRF guard (`refuseForeignWrite`) intentionally rejects with `403` to protect cookie-authenticated sessions.

## 3. Authentication & deployment limitations

- **Encryption key prerequisite (`EMAIL_CREDENTIAL_KEY`):** Lettre encrypts and rotates backend-managed `lta_...` connection secrets using `EMAIL_CREDENTIAL_KEY` (a base64-encoded 32-byte key stored via `wrangler secret put EMAIL_CREDENTIAL_KEY --env production` or in `.dev.vars` for local dev). Connecting an agent fails with a configuration refusal until this key is set.
- **Deployments gated by Cloudflare Access at the edge:** When Cloudflare Access sits in front of your custom domain, edge requests to `/api/mcp` carrying only `Authorization: Bearer lta_...` are intercepted at Cloudflare's edge before reaching the Worker unless the client completes Cloudflare Access Managed OAuth, pairs requests with an Access Service Token, or has a Cloudflare Access bypass rule scoped strictly to `/api/mcp` (never disable Access on `/api/*` REST routes).
- **CLI companion (`@letretro/lettre-cli`):** Any local agent with shell access (Codex, Cursor, OpenCode, Claude Code) can also run `lettre api <METHOD> <PATH> --client <agent>` after `lettre login <url>`. Never pass `--client editor`.
- **No `editor` impersonation:** Requests authenticated with an agent credential are permanently bound on the server to that agent identifier. Supplying `Lettre-Client: editor` or another agent's name is refused.

## 4. Activity history and export

Open **Recent agent activity** in the dashboard under **Agents** to view actions across all connected agents, filter by agent, action name, outcome, or date range, and download audit logs via **Export CSV** or **Export JSON**. All stored summaries are scrubbed of subscriber email addresses and URL tokens.
