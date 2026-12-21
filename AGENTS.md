# Lettre Repository Guide for Coding Agents

Lettre is a self-hosted newsletter platform built on Cloudflare Workers, D1, R2, and Vite/TypeScript. This file provides provider-neutral engineering instructions for Codex, Cursor, OpenCode, Claude Code, and other MCP/CLI coding agents working in this repository.

## Development Commands

- `bun run dev` — start the local Worker + dashboard dev server.
- `bun run typecheck` — generate Wrangler types (`wrangler types`), build client assets, and run strict TypeScript checks across Worker and `client/`.
- `bun run check` — run Biome formatting and lint checks across the repository.
- `bun run test -- --project worker --project shared --project cli` — run Worker, shared, and CLI suites (`vitest.config.ts`). Note: running the `client` Vitest project (`happy-dom`) requires Node 22 or a `--localstorage-file` flag when using Node 26+.
- `bun run check-css-tokens` / `node scripts/check-css-tokens.mjs` — validate dashboard CSS custom properties in light/dark themes.

## Architecture & Module Boundaries

- `shared/` — pure runtime-neutral contracts shared across Worker, dashboard `client/`, and tests (`shared/agents.ts`, `shared/who_acted.ts`, `shared/mcp.ts`, `shared/reference.ts`). Never import Worker or DOM globals here.
- `src/app.ts` & `src/router.ts` — declarative `RouteDef` manifest driving auth middleware (`requireAuth`), CSRF/foreign-write protection (`refuseForeignWrite`), strict parameter validation (`src/lib/strict.ts`), OpenAPI generation (`src/reference/`), and `/api/reference`.
- `src/mcp/` — stateless Streamable HTTP MCP server at `/api/mcp` (`server.ts`, `tools.ts`, `instructions.ts`). Supports Claude, OpenAI Codex, Cursor, OpenCode, and MCP Inspector (Proxy Mode).
- `src/agents/` & `src/db/agents.ts` — provider-neutral connection lifecycle, encrypted/digested credentials (`AgentCredentialManager`), inheritance/override permission resolution (`checkAgentPermission`), and scrubbed/filterable/exportable `agent_activity` logging.
- `client/` & `public/dashboard/` — vanilla TypeScript + DOM dashboard SPA (`client/agents/agents.ts`, `client/router.ts`, `public/dashboard/index.html`, `public/dashboard/styles.css`).
- `packages/lettre-cli/` — zero-dependency CLI (`lettre login`, `lettre logout`, `lettre api`, `lettre init`).

## Non-Negotiable Security & Attribution Rules

1. **Never impersonate `editor`:** Automated agents and MCP connections must use their agent identifier (`codex`, `cursor`, `opencode`, `claude`, `claude-code`, `mcp-inspector`), never `editor`. Backend-managed connection credentials reject `Lettre-Client: editor` or conflicting client headers.
2. **Never commit or print secrets:** Store agent credentials only through backend encryption/hashing (`src/lib/credential_cipher.ts`, SHA-256 digests). Scrubbed logs (`scrub()` in `src/lib/log.ts`) must never emit raw emails or tokens.
3. **Preserve confirmation rules:** High-impact operations (`schedule_send`, `remake_required` on settings/template changes, subscriber import attestations) require explicit human confirmation and preserve dashboard-only boundaries for destructive/bulk operations (`bulk: true` routes are blocked from `lettre_api_read`).
4. **D1 / SQLite invariants:** All tables in `migrations/` must use SQLite `STRICT`, batch parameter lists via `json_each(?)`, and keep `src/db/migrations.ts`, `test/schema.spec.ts`, `test/support/fixtures.ts`, and `src/db/seed.ts` synchronized.
