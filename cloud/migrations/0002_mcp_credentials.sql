-- Per-project read-only MCP credentials and individual revocation.
-- Applied sequentially after 0001_core_schema.sql.

CREATE TABLE IF NOT EXISTS mcp_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('token', 'oauth')),
  label TEXT NOT NULL,
  client_id TEXT,
  granted_repos TEXT[] NOT NULL CHECK (cardinality(granted_repos) > 0),
  revoked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mcp_credentials_user
  ON mcp_credentials (user_id, created_at DESC);

ALTER TABLE mcp_credentials ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON mcp_credentials;
CREATE POLICY tenant_isolation ON mcp_credentials
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE oauth_codes
  ADD COLUMN IF NOT EXISTS granted_repos TEXT[];

ALTER TABLE oauth_refresh_tokens
  ADD COLUMN IF NOT EXISTS granted_repos TEXT[],
  ADD COLUMN IF NOT EXISTS credential_id TEXT REFERENCES mcp_credentials(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_credential
  ON oauth_refresh_tokens (credential_id);
