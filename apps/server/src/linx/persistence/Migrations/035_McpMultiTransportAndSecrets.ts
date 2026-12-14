import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE mcp_connections_new (
     connection_id TEXT PRIMARY KEY, name TEXT NOT NULL,
     transport TEXT NOT NULL CHECK(transport IN ('streamable-http','streamable_http','sse','stdio')),
     current_revision INTEGER NOT NULL, disabled_at TEXT, revoked_generation INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL, logical_server_key TEXT
    )
  `;
  yield* sql`
    INSERT INTO mcp_connections_new SELECT *, name FROM mcp_connections
  `;
  yield* sql`
    CREATE TABLE mcp_connection_revisions_new (
      connection_id TEXT NOT NULL REFERENCES mcp_connections_new(connection_id),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      config_hash TEXT NOT NULL,
      transport_kind TEXT NOT NULL DEFAULT 'streamable_http' CHECK (transport_kind IN ('streamable_http', 'sse', 'stdio')),
      endpoint TEXT,
      auth_kind TEXT NOT NULL DEFAULT 'none',
      secret_ref TEXT,
      http_config_json TEXT,
      stdio_config_json TEXT,
      env_secret_bindings_json TEXT,
      header_secret_bindings_json TEXT,
      discovery_status TEXT NOT NULL DEFAULT 'verified' CHECK (discovery_status IN ('pending', 'verified', 'failed')),
      discovery_error TEXT,
      tools_json TEXT NOT NULL DEFAULT '[]',
      schema_hash TEXT,
      source_agent TEXT,
      source_locator TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, revision),
      CHECK (
        (transport_kind = 'stdio' AND stdio_config_json IS NOT NULL)
        OR (transport_kind IN ('streamable_http', 'sse') AND endpoint IS NOT NULL)
      )
    )
  `;
  yield* sql`
    INSERT INTO mcp_connection_revisions_new
     (connection_id,revision,endpoint,config_hash,tools_json,created_at,auth_kind,secret_ref,schema_hash)
     SELECT connection_id,revision,endpoint,config_hash,tools_json,created_at,auth_kind,secret_ref,config_hash FROM mcp_connection_revisions
  `;
  yield* sql`
    DROP TABLE mcp_connection_revisions
  `;
  yield* sql`
    DROP TABLE mcp_connections
  `;
  yield* sql`
    ALTER TABLE mcp_connections_new RENAME TO mcp_connections
  `;
  yield* sql`
    ALTER TABLE mcp_connection_revisions_new RENAME TO mcp_connection_revisions
  `;
  yield* sql`
    CREATE INDEX idx_mcp_connection_revisions_hash ON mcp_connection_revisions(connection_id,config_hash)
  `;
  yield* sql`
    CREATE TABLE mcp_sync_states (
      connection_id TEXT NOT NULL REFERENCES mcp_connections(connection_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      server_key TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      last_synced_revision INTEGER CHECK (last_synced_revision IS NULL OR last_synced_revision >= 1),
      config_digest TEXT,
      target_config_path TEXT NOT NULL,
      last_synced_at TEXT,
      last_error TEXT,
      PRIMARY KEY (connection_id, agent_id)
    )
  `;
  yield* sql`
    CREATE INDEX idx_mcp_sync_states_agent
      ON mcp_sync_states(agent_id, server_key)
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_mcp_sync_states_active_key
      ON mcp_sync_states(agent_id, server_key)
      WHERE enabled = 1
  `;
  if ((yield* sql`PRAGMA foreign_key_check`).length)
    return yield* Effect.die(new Error("Invalid MCP foreign key"));
});
