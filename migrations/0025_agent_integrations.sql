-- Issue #3: Provider-neutral agent connection registry, global and
-- per-connection permissions, and scrubbed agent activity history.

CREATE TABLE agent_connections (
  id TEXT PRIMARY KEY,
  human_id TEXT NOT NULL,
  human_email TEXT,
  agent_id TEXT NOT NULL CHECK (agent_id <> 'editor'),
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('coding_agent', 'testing_client')),
  auth_method TEXT NOT NULL CHECK (auth_method IN ('cloudflare_access_oauth', 'app_token', 'service_delegate', 'dev_token')),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired', 'reauth_required')),
  credential_ciphertext TEXT,
  credential_hash TEXT,
  refresh_ciphertext TEXT,
  credential_expires_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_reason TEXT CHECK (revoked_reason IS NULL OR revoked_reason IN ('user_disconnected', 'credential_rotated', 'account_suspended', 'security_revocation', 'account_deleted'))
) STRICT;

-- At most one non-revoked connection per (human_id, agent_id). Revoked rows
-- stay queryable for audit history without blocking future reconnections.
CREATE UNIQUE INDEX idx_agent_connections_active_pair
  ON agent_connections (human_id, agent_id)
  WHERE status <> 'revoked';

CREATE INDEX idx_agent_connections_human
  ON agent_connections (human_id, status, updated_at DESC);

CREATE INDEX idx_agent_connections_hash
  ON agent_connections (credential_hash)
  WHERE credential_hash IS NOT NULL;

CREATE TABLE agent_global_permissions (
  human_id TEXT PRIMARY KEY,
  permissions_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by_human_id TEXT NOT NULL
) STRICT;

CREATE TABLE agent_connection_overrides (
  connection_id TEXT PRIMARY KEY REFERENCES agent_connections(id) ON DELETE CASCADE,
  overrides_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by_human_id TEXT NOT NULL
) STRICT;

CREATE TABLE agent_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  human_id TEXT NOT NULL,
  agent_id TEXT NOT NULL CHECK (agent_id <> 'editor'),
  connection_id TEXT REFERENCES agent_connections(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  resource TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied_permission', 'refused', 'error')),
  refusal_code TEXT,
  summary TEXT
) STRICT;

CREATE INDEX idx_agent_activity_human_date
  ON agent_activity (human_id, at DESC, id DESC);

CREATE INDEX idx_agent_activity_agent_date
  ON agent_activity (human_id, agent_id, at DESC, id DESC);

CREATE INDEX idx_agent_activity_action_date
  ON agent_activity (human_id, action, at DESC, id DESC);
