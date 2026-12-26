#![allow(unused_imports)]

pub(crate) use anyhow::{anyhow, Context, Result};
pub(crate) use rusqlite::{params, Connection, OptionalExtension};
pub(crate) use serde::Serialize;
pub(crate) use serde_json::Value;
pub(crate) use std::path::{Path, PathBuf};

/// Current SQLite schema version.
pub const SCHEMA_VERSION: i64 = 35;

/// Absolute approval deadline for a newly submitted Plan or Goal proposal.
pub const PLAN_APPROVAL_TIMEOUT_MS: i64 = 30 * 60 * 1000;

/// Durable notification rows kept globally.
pub const NOTIFICATION_KEEP: i64 = 200;

mod background_agents_migration;
mod env_overlay_migration;
mod memory_migration;
mod messages_identity_migration;
mod migrations;
mod model;
mod plugin_providers_migration;
mod project_groups;
mod queue_kind_migration;
mod repositories;
mod sandbox_migration;
mod schema;
mod session_collaboration_migration;
mod session_events_migration;
mod session_state_migration;
mod session_title_source_migration;
mod shares_migration;
mod state_resource_provider_migration;
mod usage_events_migration;
mod worktree_migration;
pub(crate) use background_agents_migration::migrate_v30_to_v31;
pub(crate) use env_overlay_migration::migrate_v27_to_v28;
pub(crate) use memory_migration::migrate_v29_to_v30;
pub(crate) use messages_identity_migration::migrate_v25_to_v26;
pub(crate) use migrations::{
    archive_legacy_db, create_migration_backup, migrate_and_validate_top_level_mode,
    migrate_app_settings, migrate_v10_to_v15, migrate_v11_to_v15, migrate_v12_to_v15,
    migrate_v13_to_v15, migrate_v14_to_v15, migrate_v17_to_v18, migrate_v18_to_v19,
    migrate_v19_to_v20, migrate_v20_to_v21, migrate_v7_to_v8, migrate_v8_to_v15, migrate_v9_to_v15,
    migration_backup_path, validate_session_modes,
};
pub(crate) use model::PlanWorkRow;
pub use model::{Database, ProjectMemoryEntryRecord, ProjectMemoryRecord, ProjectRecord};
pub use project_groups::{
    ProjectGroupContextRecord, ProjectGroupRecord, ProjectGroupRoot, RemoteWorkspace,
    REMOTE_PROJECT_PREFIX,
};
pub(crate) use queue_kind_migration::migrate_v28_to_v29;
pub(crate) use repositories::{
    canonical_project_path, normalize_project_path, project_display_name,
    strip_obsolete_plan_approval_permission_mode, upsert_project_row, MAX_PROJECT_MEMORY_BYTES,
    OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE,
};
pub(crate) use sandbox_migration::migrate_v31_to_v32;
pub(crate) use schema::{
    PLAN_APPROVALS_SCHEMA, SANDBOXES_DDL, SCHEMA_LATEST, SESSION_EVENTS_DDL, SESSION_TODO_DDL,
    SHARES_DDL, USAGE_EVENTS_DDL,
};
pub(crate) use session_events_migration::migrate_v32_to_v33;
pub(crate) use session_state_migration::{migrate_v24_to_v25, SESSION_STATES_DDL};
pub(crate) use session_title_source_migration::migrate_v22_to_v23;
pub(crate) use shares_migration::migrate_v34_to_v35;
pub(crate) use state_resource_provider_migration::migrate_v26_to_v27;
pub(crate) use usage_events_migration::migrate_v33_to_v34;
pub(crate) use worktree_migration::{migrate_v23_to_v24, WORKTREE_DDL};

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Parse an RFC3339 timestamp into epoch ms, falling back to `now`.
pub fn ts_to_ms(value: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|_| now_ms())
}

/// Epoch ms -> RFC3339 (UTC, `Z` suffix) for the wire format.
pub fn ms_to_ts(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests;
