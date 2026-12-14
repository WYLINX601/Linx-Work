import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE remote_skill_sources (
      source_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('github', 'skills_sh')),
      label TEXT NOT NULL,
      repo_slug TEXT,
      branch TEXT,
      base_path TEXT,
      is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      pat_secret_ref TEXT,
      last_checked_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO remote_skill_sources
      (source_id, provider, label, repo_slug, branch, base_path, is_builtin, enabled, created_at, updated_at)
    VALUES
      ('builtin:skills_sh', 'skills_sh', 'skills.sh 公共市场', NULL, NULL, NULL, 1, 1, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z'),
      ('builtin:anthropics_skills', 'github', 'Anthropic Official Skills', 'anthropics/skills', 'main', 'skills', 1, 1, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z'),
      ('builtin:composio_awesome', 'github', 'Composio Awesome Claude Skills', 'ComposioHQ/awesome-claude-skills', 'master', '', 1, 1, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')
  `;
  yield* sql`
    CREATE TABLE skill_groups (
      group_id TEXT PRIMARY KEY,
      name_key TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
      color_token TEXT NOT NULL CHECK (color_token IN ('blue', 'emerald', 'violet', 'amber', 'rose', 'teal', 'gray')),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE skill_active_projections (
      logical_name_key TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      group_id TEXT REFERENCES skill_groups(group_id) ON DELETE SET NULL,
      active_package_id TEXT NOT NULL,
      active_revision INTEGER NOT NULL CHECK (active_revision >= 1),
      active_content_hash TEXT NOT NULL,
      dir_digest TEXT NOT NULL,
      materialized_path TEXT NOT NULL,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('local_import', 'external_agent', 'github', 'skills_sh', 'bundle', 'manual')),
      source_agent TEXT,
      source_locator TEXT,
      remote_source_id TEXT REFERENCES remote_skill_sources(source_id) ON DELETE SET NULL,
      remote_version_or_sha TEXT,
      last_upstream_checked_at TEXT,
      available_upstream_sha TEXT,
      available_upstream_summary_json TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (active_package_id, active_revision)
        REFERENCES skill_package_revisions(package_id, revision)
    )
  `;
  yield* sql`
    CREATE INDEX idx_skill_active_projections_package
      ON skill_active_projections(active_package_id, active_revision)
  `;
  yield* sql`
    CREATE INDEX idx_skill_active_projections_group
      ON skill_active_projections(group_id)
  `;
  yield* sql`
    CREATE TABLE studio_sync_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO studio_sync_settings (setting_key, setting_value_json, updated_at)
    VALUES ('default_projection_mode', '"symlink"', '2026-12-14T00:00:00.000Z')
  `;
  yield* sql`
    CREATE TABLE agent_sync_targets (
      agent_id TEXT PRIMARY KEY,
      skill_dir TEXT,
      mcp_config_path TEXT,
      skill_dir_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (skill_dir_confirmed IN (0, 1)),
      mcp_config_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (mcp_config_confirmed IN (0, 1)),
      preferred_projection_mode TEXT CHECK (preferred_projection_mode IS NULL OR preferred_projection_mode IN ('symlink', 'copy')),
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE skill_sync_states (
      logical_name_key TEXT NOT NULL REFERENCES skill_active_projections(logical_name_key) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      projection_mode TEXT NOT NULL CHECK (projection_mode IN ('symlink', 'copy')),
      target_path TEXT NOT NULL,
      projected_digest TEXT,
      last_synced_at TEXT,
      last_error TEXT,
      PRIMARY KEY (logical_name_key, agent_id)
    )
  `;
  yield* sql`
    CREATE TABLE studio_sync_backups (
      backup_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      asset_type TEXT NOT NULL CHECK (asset_type IN ('skill', 'mcp')),
      asset_key TEXT NOT NULL,
      is_baseline INTEGER NOT NULL DEFAULT 0 CHECK (is_baseline IN (0, 1)),
      action_kind TEXT NOT NULL CHECK (action_kind IN ('takeover_skill', 'overwrite_skill', 'write_mcp', 'uninstall_skill', 'uninstall_mcp', 'restore')),
      logical_name_or_server TEXT,
      original_path TEXT NOT NULL,
      backup_dir TEXT NOT NULL,
      summary_redacted TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_studio_sync_backups_baseline
      ON studio_sync_backups(agent_id, asset_type, asset_key)
      WHERE is_baseline = 1
  `;
  yield* sql`
    CREATE INDEX idx_studio_sync_backups_rolling
      ON studio_sync_backups(agent_id, asset_type, asset_key, is_baseline, created_at DESC)
  `;
  yield* sql`
    CREATE TABLE studio_sync_receipts (
      environment_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      item_key TEXT NOT NULL DEFAULT '__single__',
      operation_kind TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, actor, client_request_id, item_key)
    )
  `;
  yield* sql`
    CREATE INDEX idx_studio_sync_receipts_created
      ON studio_sync_receipts(created_at)
  `;
});
