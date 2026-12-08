-- The registry no longer runs MCP servers: no end-user MCP (so no hosting switch or connector branding),
-- no management MCP (so no OAuth provider for AI assistants, and no active environment per member).
-- Servers read each environment's manifest from static hosting with @app-mcp/sdk, with no token; people
-- sign in only for `app-mcp login`. Server tokens are gone with the MCP they opened.
DROP TABLE "oauthClientAssertion";
DROP TABLE "oauthConsent";
DROP TABLE "oauthAccessToken";
DROP TABLE "oauthRefreshToken";
DROP TABLE "oauthClientResource";
DROP TABLE "oauthResource";
DROP TABLE "oauthClient";
DROP TABLE "jwks";
ALTER TABLE workspaces DROP COLUMN hosted;
ALTER TABLE workspaces DROP COLUMN title;
ALTER TABLE workspaces DROP COLUMN description;
ALTER TABLE workspaces DROP COLUMN website_url;
ALTER TABLE workspaces DROP COLUMN icon;
ALTER TABLE workspaces DROP COLUMN icon_type;
ALTER TABLE workspaces DROP COLUMN icon_hash;
ALTER TABLE members DROP COLUMN environment;
CREATE TABLE tokens_next (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('publish', 'admin')),
  environments TEXT,
  hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
INSERT INTO tokens_next (id, workspace_id, name, scope, environments, hash, created_at)
  SELECT id, workspace_id, name, scope, environments, hash, created_at FROM tokens WHERE scope != 'server' AND hash IS NOT NULL;
DROP TABLE tokens;
ALTER TABLE tokens_next RENAME TO tokens;
