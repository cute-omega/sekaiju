//! Resident background agents owned by one conversation (schema v31).
//!
//! Each agent is a stored instruction plus a trigger (`manual`, `interval`, or
//! `cron`). A run uses a deterministic internal session `bg-<agentId>` so the
//! agent keeps its own transcript across wakes. Host-core owns state, schedule
//! computation, run admission/finalization, and report queuing; Electron main
//! drives the actual turn through the existing prompt/permission pipeline.

use anyhow::{anyhow, Result};
use chrono::{Datelike, Duration as ChronoDuration, Local, TimeZone};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, ts_to_ms, Database};
use crate::scheduled::timing::Schedule;

pub const MAX_BACKGROUND_AGENTS_PER_SESSION: i64 = 8;
pub const MAX_TITLE_CHARS: usize = 80;
pub const MAX_INSTRUCTIONS_CHARS: usize = 4000;
pub const MAX_REPORT_CHARS: usize = 2000;
pub const MIN_INTERVAL_SECONDS: u64 = 60;

pub const STATUS_IDLE: &str = "idle";
pub const STATUS_RUNNING: &str = "running";
pub const STATUS_PAUSED: &str = "paused";
pub const STATUS_FINISHED: &str = "finished";

pub const TRIGGER_MANUAL: &str = "manual";
pub const TRIGGER_INTERVAL: &str = "interval";
pub const TRIGGER_CRON: &str = "cron";

pub fn internal_session_id(agent_id: &str) -> String {
    format!("bg-{agent_id}")
}

pub fn agent_id_from_internal_session(session_id: &str) -> Option<&str> {
    session_id.strip_prefix("bg-").filter(|id| !id.is_empty())
}

#[derive(Debug)]
pub enum BackgroundAgentError {
    Invalid(String),
    Limit(String),
    NotFound(String),
    Conflict(String),
    Internal(anyhow::Error),
}

impl BackgroundAgentError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid(_) => "INVALID_ARGUMENT",
            Self::Limit(_) => "LIMIT_EXCEEDED",
            Self::NotFound(_) => "NOT_FOUND",
            Self::Conflict(_) => "CONFLICT",
            Self::Internal(_) => "INTERNAL",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::Invalid(message)
            | Self::Limit(message)
            | Self::NotFound(message)
            | Self::Conflict(message) => message.clone(),
            Self::Internal(error) => error.to_string(),
        }
    }
}

impl std::fmt::Display for BackgroundAgentError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message())
    }
}

impl std::error::Error for BackgroundAgentError {}

impl From<anyhow::Error> for BackgroundAgentError {
    fn from(error: anyhow::Error) -> Self {
        Self::Internal(error)
    }
}

impl From<rusqlite::Error> for BackgroundAgentError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Internal(error.into())
    }
}

fn invalid(message: impl Into<String>) -> BackgroundAgentError {
    BackgroundAgentError::Invalid(message.into())
}

fn conflict(message: impl Into<String>) -> BackgroundAgentError {
    BackgroundAgentError::Conflict(message.into())
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundAgent {
    pub id: String,
    pub session_id: String,
    pub internal_session_id: String,
    pub title: String,
    pub instructions: String,
    pub trigger_kind: String,
    pub trigger_spec: Option<String>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_report: Option<String>,
    pub run_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginRunResult {
    pub agent: BackgroundAgent,
    pub session_id: String,
    pub prompt: String,
    pub run_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishRunResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<BackgroundAgent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<String>,
    pub queued: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_entry_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_error: Option<String>,
}

const COLUMNS: &str = "id, session_id, title, instructions, trigger_kind, trigger_spec, status,
    created_at, updated_at, last_run_at, next_run_at, last_error, last_report, run_count";

fn row_to_agent(row: &rusqlite::Row<'_>) -> rusqlite::Result<BackgroundAgent> {
    let id: String = row.get(0)?;
    Ok(BackgroundAgent {
        internal_session_id: internal_session_id(&id),
        id,
        session_id: row.get(1)?,
        title: row.get(2)?,
        instructions: row.get(3)?,
        trigger_kind: row.get(4)?,
        trigger_spec: row.get(5)?,
        status: row.get(6)?,
        created_at: ms_to_ts(row.get(7)?),
        updated_at: ms_to_ts(row.get(8)?),
        last_run_at: row.get::<_, Option<i64>>(9)?.map(ms_to_ts),
        next_run_at: row.get::<_, Option<i64>>(10)?.map(ms_to_ts),
        last_error: row.get(11)?,
        last_report: row.get(12)?,
        run_count: row.get(13)?,
    })
}

fn normalize_title(title: Option<&str>) -> Result<String, BackgroundAgentError> {
    let title = title.unwrap_or("").trim();
    if title.is_empty() {
        return Err(invalid("background agent title must not be empty"));
    }
    if title.contains('\0') || title.chars().count() > MAX_TITLE_CHARS {
        return Err(invalid(format!(
            "background agent title must be at most {MAX_TITLE_CHARS} characters"
        )));
    }
    Ok(title.to_string())
}

fn normalize_instructions(instructions: Option<&str>) -> Result<String, BackgroundAgentError> {
    let instructions = instructions.unwrap_or("").trim();
    if instructions.is_empty() {
        return Err(invalid("background agent instructions must not be empty"));
    }
    if instructions.contains('\0') || instructions.chars().count() > MAX_INSTRUCTIONS_CHARS {
        return Err(invalid(format!(
            "background agent instructions must be at most {MAX_INSTRUCTIONS_CHARS} characters"
        )));
    }
    Ok(instructions.to_string())
}

fn validate_session(db: &Database, session_id: &str) -> Result<(), BackgroundAgentError> {
    let exists: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1 AND deleted_at IS NULL)",
        params![session_id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(BackgroundAgentError::NotFound(format!(
            "session not found: {session_id}"
        )));
    }
    Ok(())
}

pub fn list(
    db: &Database,
    session_id: Option<&str>,
) -> Result<Vec<BackgroundAgent>, BackgroundAgentError> {
    let conn = db.conn();
    let sql = match session_id {
        Some(_) => format!(
            "SELECT {COLUMNS} FROM background_agents WHERE session_id = ?1 ORDER BY created_at ASC, id ASC"
        ),
        None => format!("SELECT {COLUMNS} FROM background_agents ORDER BY created_at ASC, id ASC"),
    };
    let mut statement = conn.prepare_cached(&sql)?;
    let rows = match session_id {
        Some(session_id) => statement
            .query_map(params![session_id], row_to_agent)?
            .collect::<rusqlite::Result<Vec<_>>>()?,
        None => statement
            .query_map([], row_to_agent)?
            .collect::<rusqlite::Result<Vec<_>>>()?,
    };
    Ok(rows)
}

pub fn get(db: &Database, id: &str) -> Result<Option<BackgroundAgent>, BackgroundAgentError> {
    Ok(db
        .conn()
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM background_agents WHERE id = ?1"
        ))?
        .query_row(params![id], row_to_agent)
        .optional()?)
}

fn get_on(
    conn: &rusqlite::Connection,
    id: &str,
) -> Result<Option<BackgroundAgent>, rusqlite::Error> {
    conn.prepare_cached(&format!(
        "SELECT {COLUMNS} FROM background_agents WHERE id = ?1"
    ))?
    .query_row(params![id], row_to_agent)
    .optional()
}

pub fn create(
    db: &Database,
    session_id: &str,
    title: Option<&str>,
    instructions: Option<&str>,
    trigger: Option<&Value>,
    now: i64,
) -> Result<BackgroundAgent, BackgroundAgentError> {
    validate_session(db, session_id)?;
    let title = normalize_title(title)?;
    let instructions = normalize_instructions(instructions)?;
    let trigger = parse_trigger(trigger)?;
    let next = next_run_at(trigger.kind.as_str(), trigger.spec.as_deref(), now);
    if trigger.kind != TRIGGER_MANUAL && next.is_none() {
        return Err(invalid("trigger has no upcoming occurrence"));
    }
    let tx = db.conn().unchecked_transaction()?;
    let count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM background_agents WHERE session_id = ?1",
        params![session_id],
        |row| row.get(0),
    )?;
    if count >= MAX_BACKGROUND_AGENTS_PER_SESSION {
        return Err(BackgroundAgentError::Limit(format!(
            "background agent limit reached for this session (at most {MAX_BACKGROUND_AGENTS_PER_SESSION})"
        )));
    }
    let id = format!("bga_{}", &Uuid::new_v4().simple().to_string()[..12]);
    tx.execute(
        "INSERT INTO background_agents (
            id, session_id, title, instructions, trigger_kind, trigger_spec, status,
            created_at, updated_at, last_run_at, next_run_at, last_error, last_report,
            run_count, active_run
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, NULL, ?9, NULL, NULL, 0, 0)",
        params![
            id,
            session_id,
            title,
            instructions,
            trigger.kind,
            trigger.spec,
            STATUS_IDLE,
            now,
            next
        ],
    )?;
    let agent = get_on(&tx, &id)?.ok_or_else(|| {
        BackgroundAgentError::Internal(anyhow!("background agent insert vanished"))
    })?;
    tx.commit()?;
    Ok(agent)
}

pub fn update(
    db: &Database,
    id: &str,
    title: Option<&str>,
    instructions: Option<&str>,
    trigger: Option<&Value>,
    now: i64,
) -> Result<BackgroundAgent, BackgroundAgentError> {
    if title.is_none() && instructions.is_none() && trigger.is_none() {
        return Err(invalid(
            "background agent update requires title, instructions, or trigger",
        ));
    }
    let tx = db.conn().unchecked_transaction()?;
    let existing = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    let title = match title {
        Some(value) => normalize_title(Some(value))?,
        None => existing.title.clone(),
    };
    let instructions = match instructions {
        Some(value) => normalize_instructions(Some(value))?,
        None => existing.instructions.clone(),
    };
    let (trigger_kind, trigger_spec) = match trigger {
        Some(value) => {
            let parsed = parse_trigger(Some(value))?;
            if parsed.kind != TRIGGER_MANUAL
                && next_run_at(parsed.kind.as_str(), parsed.spec.as_deref(), now).is_none()
            {
                return Err(invalid("trigger has no upcoming occurrence"));
            }
            (parsed.kind, parsed.spec)
        }
        None => (existing.trigger_kind.clone(), existing.trigger_spec.clone()),
    };
    let next_run_at = if existing.status == STATUS_IDLE {
        next_run_at(&trigger_kind, trigger_spec.as_deref(), now)
    } else {
        existing.next_run_at.as_deref().map(ts_to_ms)
    };
    tx.execute(
        "UPDATE background_agents
         SET title = ?1, instructions = ?2, trigger_kind = ?3, trigger_spec = ?4,
             next_run_at = ?5, updated_at = ?6
         WHERE id = ?7",
        params![
            title,
            instructions,
            trigger_kind,
            trigger_spec,
            next_run_at,
            now,
            id
        ],
    )?;
    let agent = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    tx.commit()?;
    Ok(agent)
}

pub fn pause(db: &Database, id: &str, now: i64) -> Result<BackgroundAgent, BackgroundAgentError> {
    let tx = db.conn().unchecked_transaction()?;
    let existing = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    if existing.status == STATUS_FINISHED {
        return Err(conflict("finished background agent cannot be paused"));
    }
    tx.execute(
        "UPDATE background_agents
         SET status = ?1, next_run_at = NULL, updated_at = ?2
         WHERE id = ?3",
        params![STATUS_PAUSED, now, id],
    )?;
    let agent = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    tx.commit()?;
    Ok(agent)
}

pub fn resume(db: &Database, id: &str, now: i64) -> Result<BackgroundAgent, BackgroundAgentError> {
    let tx = db.conn().unchecked_transaction()?;
    let existing = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    if existing.status == STATUS_FINISHED {
        return Err(conflict("finished background agent cannot be resumed"));
    }
    let active: i64 = tx.query_row(
        "SELECT active_run FROM background_agents WHERE id = ?1",
        params![id],
        |row| row.get(0),
    )?;
    if active != 0 {
        // The current run keeps going; recording `running` avoids scheduling a
        // second copy while it is in flight, and finish reschedules.
        tx.execute(
            "UPDATE background_agents
             SET status = ?1, next_run_at = NULL, updated_at = ?2
             WHERE id = ?3",
            params![STATUS_RUNNING, now, id],
        )?;
    } else {
        let next = next_run_at(
            &existing.trigger_kind,
            existing.trigger_spec.as_deref(),
            now,
        );
        tx.execute(
            "UPDATE background_agents
             SET status = ?1, next_run_at = ?2, updated_at = ?3
             WHERE id = ?4",
            params![STATUS_IDLE, next, now, id],
        )?;
    }
    let agent = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    tx.commit()?;
    Ok(agent)
}

pub fn stop(db: &Database, id: &str, now: i64) -> Result<BackgroundAgent, BackgroundAgentError> {
    let tx = db.conn().unchecked_transaction()?;
    get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    tx.execute(
        "UPDATE background_agents
         SET status = ?1, next_run_at = NULL, updated_at = ?2
         WHERE id = ?3",
        params![STATUS_FINISHED, now, id],
    )?;
    let agent = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    tx.commit()?;
    Ok(agent)
}

pub fn run_now(db: &Database, id: &str, now: i64) -> Result<BackgroundAgent, BackgroundAgentError> {
    let tx = db.conn().unchecked_transaction()?;
    let existing = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    let active: i64 = tx.query_row(
        "SELECT active_run FROM background_agents WHERE id = ?1",
        params![id],
        |row| row.get(0),
    )?;
    if active != 0 || existing.status == STATUS_RUNNING {
        return Err(conflict("background agent is already running"));
    }
    if existing.status == STATUS_FINISHED {
        return Err(conflict("finished background agent cannot be run"));
    }
    tx.execute(
        "UPDATE background_agents
         SET status = ?1, next_run_at = ?2, updated_at = ?3
         WHERE id = ?4",
        params![STATUS_IDLE, now, now, id],
    )?;
    let agent = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    tx.commit()?;
    Ok(agent)
}

pub fn delete(db: &Database, id: &str, now: i64) -> Result<bool, BackgroundAgentError> {
    let existing = get(db, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    if existing.status == STATUS_RUNNING {
        return Err(conflict(
            "running background agent cannot be deleted; stop or wait for it to finish",
        ));
    }
    let conn = db.conn();
    let active: i64 = conn
        .prepare_cached("SELECT active_run FROM background_agents WHERE id = ?1")?
        .query_row(params![id], |row| row.get(0))
        .optional()?
        .unwrap_or(0);
    if active != 0 {
        return Err(conflict("running background agent cannot be deleted"));
    }
    let removed = conn
        .prepare_cached("DELETE FROM background_agents WHERE id = ?1")?
        .execute(params![id])?;
    let _ = now;
    if removed > 0 {
        let internal = internal_session_id(&existing.id);
        let has_turn: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE session_id = ?1 AND status = 'running')",
            params![internal],
            |row| row.get(0),
        )?;
        if !has_turn {
            crate::sessions::delete_session(db, &internal)?;
        }
    }
    Ok(removed > 0)
}

pub fn due_ids(db: &Database, now: i64, limit: usize) -> Result<Vec<String>, BackgroundAgentError> {
    let mut statement = db.conn().prepare_cached(
        "SELECT id FROM background_agents
         WHERE status = 'idle' AND active_run = 0
           AND next_run_at IS NOT NULL AND next_run_at <= ?1
         ORDER BY next_run_at ASC, id ASC
         LIMIT ?2",
    )?;
    let rows = statement
        .query_map(params![now, limit as i64], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

fn ensure_internal_session(
    conn: &rusqlite::Connection,
    agent: &BackgroundAgent,
    now: i64,
) -> Result<(), BackgroundAgentError> {
    let parent: Option<Option<i64>> = conn
        .query_row(
            "SELECT project_id FROM sessions WHERE id = ?1 AND deleted_at IS NULL",
            params![agent.session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(project_id) = parent else {
        return Err(BackgroundAgentError::NotFound(format!(
            "owning session not found: {}",
            agent.session_id
        )));
    };
    let title = format!("Background: {}", agent.title);
    let title: String = title.chars().take(MAX_TITLE_CHARS).collect();
    let internal = internal_session_id(&agent.id);
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        params![internal],
        |row| row.get(0),
    )?;
    if exists {
        conn.execute(
            "UPDATE sessions
             SET title = ?1, project_id = ?2, mode = 'agent', permission_mode = 'ask',
                 deleted_at = NULL
             WHERE id = ?3",
            params![title, project_id, internal],
        )?;
    } else {
        conn.execute(
            "INSERT INTO sessions (
                id, title, project_id, provider_id, model_id, mode, title_source,
                thinking_level, permission_mode, source, created_at, updated_at
             ) VALUES (?1, ?2, ?3, NULL, NULL, 'agent', 'manual', 'off', 'ask',
                       'background_agent', ?4, ?4)",
            params![internal, title, project_id, now],
        )?;
    }
    Ok(())
}

fn recent_assistant_conclusions(db: &Database, session_id: &str, limit: usize) -> Vec<String> {
    let Ok(records) = crate::transcripts::read_transcript(db.data_dir(), session_id) else {
        return Vec::new();
    };
    let mut conclusions: Vec<String> = records
        .into_iter()
        .map(crate::sessions::record_to_ui)
        .filter(|message| message.role == "assistant" && !message.content.trim().is_empty())
        .map(|message| {
            let text: String = message.content.trim().chars().take(500).collect();
            text
        })
        .collect();
    if conclusions.len() > limit {
        conclusions = conclusions.split_off(conclusions.len() - limit);
    }
    conclusions
}

fn unfinished_todos(db: &Database, session_id: &str) -> Vec<String> {
    let Ok(Some(snapshot)) = crate::todos::get(db, session_id) else {
        return Vec::new();
    };
    snapshot
        .todos
        .into_iter()
        .filter(|item| matches!(item.status.as_str(), "pending" | "in_progress"))
        .take(20)
        .map(|item| format!("- [{}] {}", item.status, item.content))
        .collect()
}

fn build_prompt(db: &Database, agent: &BackgroundAgent) -> String {
    let trigger = match agent.trigger_kind.as_str() {
        TRIGGER_INTERVAL => format!(
            "interval every {} seconds",
            agent.trigger_spec.as_deref().unwrap_or("?")
        ),
        TRIGGER_CRON => format!("cron {}", agent.trigger_spec.as_deref().unwrap_or("?")),
        _ => "manual".to_string(),
    };
    let conclusions = recent_assistant_conclusions(db, &agent.internal_session_id, 3);
    let todos = unfinished_todos(db, &agent.internal_session_id);
    let recent = if conclusions.is_empty() {
        "None yet.".to_string()
    } else {
        conclusions
            .iter()
            .map(|item| format!("- {item}"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let open_todos = if todos.is_empty() {
        "None.".to_string()
    } else {
        todos.join("\n")
    };
    format!(
        "You are a resident background agent waking for one work cycle in this conversation.\n\
         Title: {title}\n\
         Trigger: {trigger}\n\n\
         Instructions:\n{instructions}\n\n\
         Recent run conclusions (newest last):\n{recent}\n\n\
         Unfinished todos:\n{open_todos}\n\n\
         Finish this cycle with a concise final assistant message; the first {max_report} characters will be delivered to the main conversation as a background report. Tools that need approval still ask the user through the normal permission flow; do not assume approval.",
        title = agent.title,
        instructions = agent.instructions,
        max_report = MAX_REPORT_CHARS
    )
}

/// Atomically admit one due run, ensure the internal session exists, and
/// return the prompt for the existing runtime. A running agent can never be
/// admitted twice (`active_run` is the in-flight guard).
pub fn begin_run(
    db: &Database,
    id: &str,
    now: i64,
) -> Result<BeginRunResult, BackgroundAgentError> {
    let tx = db.conn().unchecked_transaction()?;
    let agent = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    let active: i64 = tx.query_row(
        "SELECT active_run FROM background_agents WHERE id = ?1",
        params![id],
        |row| row.get(0),
    )?;
    if active != 0 || agent.status == STATUS_RUNNING {
        return Err(conflict("background agent is already running"));
    }
    if agent.status == STATUS_FINISHED {
        return Err(conflict("finished background agent cannot run"));
    }
    if agent.status == STATUS_PAUSED {
        return Err(conflict("background agent is paused"));
    }
    let due = agent
        .next_run_at
        .as_deref()
        .map(ts_to_ms)
        .is_some_and(|next| next <= now);
    if !due {
        return Err(conflict("background agent is not due"));
    }
    ensure_internal_session(&tx, &agent, now)?;
    tx.execute(
        "UPDATE background_agents
         SET status = ?1, active_run = 1, last_run_at = ?2, updated_at = ?2,
             last_error = NULL, run_count = run_count + 1
         WHERE id = ?3",
        params![STATUS_RUNNING, now, id],
    )?;
    let agent = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    let prompt = build_prompt(db, &agent);
    tx.commit()?;
    Ok(BeginRunResult {
        agent,
        session_id: internal_session_id(id),
        prompt,
        run_at: ms_to_ts(now),
    })
}

fn truncate_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        text.to_string()
    } else {
        text.chars().take(limit).collect()
    }
}

fn last_assistant_text(db: &Database, session_id: &str) -> Option<String> {
    let records = crate::transcripts::read_transcript(db.data_dir(), session_id).ok()?;
    records
        .into_iter()
        .rev()
        .map(crate::sessions::record_to_ui)
        .find(|message| message.role == "assistant" && !message.content.trim().is_empty())
        .map(|message| message.content.trim().to_string())
}

/// Finalize one active run: capture the final assistant report (2000 chars),
/// record errors, deliver a `background_report` into the owning session's
/// queue, and compute the next occurrence from the trigger. Idempotent: once
/// `active_run` is cleared a duplicate terminal event is a no-op.
pub fn finish_run(
    db: &Database,
    id: &str,
    status: &str,
    error_code: Option<&str>,
    report_text: Option<&str>,
    now: i64,
) -> Result<FinishRunResult, BackgroundAgentError> {
    let tx = db.conn().unchecked_transaction()?;
    let agent = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    let active: i64 = tx.query_row(
        "SELECT active_run FROM background_agents WHERE id = ?1",
        params![id],
        |row| row.get(0),
    )?;
    if active == 0 {
        return Ok(FinishRunResult {
            agent: Some(agent),
            report: None,
            queued: false,
            queue_entry_id: None,
            queue_error: None,
        });
    }
    let failed = status != "completed" || error_code.is_some();
    let code = error_code
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(if failed { "RUN_FAILED" } else { "" })
        .to_string();
    let final_text = match report_text.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => text.to_string(),
        None => last_assistant_text(db, &agent.internal_session_id).unwrap_or_default(),
    };
    let report = if failed {
        let body = if final_text.is_empty() {
            format!("Background agent \"{}\" failed ({}).", agent.title, code)
        } else {
            format!(
                "Background agent \"{}\" failed ({}).\n\n{}",
                agent.title, code, final_text
            )
        };
        truncate_chars(&body, MAX_REPORT_CHARS)
    } else if final_text.is_empty() {
        format!(
            "Background agent \"{}\" finished without a report.",
            agent.title
        )
    } else {
        truncate_chars(&final_text, MAX_REPORT_CHARS)
    };
    let next_status = match agent.status.as_str() {
        STATUS_FINISHED => STATUS_FINISHED,
        STATUS_PAUSED => STATUS_PAUSED,
        _ => STATUS_IDLE,
    };
    let next_run_at = if next_status == STATUS_IDLE {
        next_run_at(&agent.trigger_kind, agent.trigger_spec.as_deref(), now)
    } else {
        None
    };
    let last_error = failed.then(|| truncate_chars(&code, 500));
    tx.execute(
        "UPDATE background_agents
         SET status = ?1, active_run = 0, next_run_at = ?2, last_error = ?3,
             last_report = ?4, updated_at = ?5
         WHERE id = ?6",
        params![next_status, next_run_at, last_error, report, now, id],
    )?;
    let updated = get_on(&tx, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    tx.commit()?;

    let (queued, queue_entry_id, queue_error) = match crate::turn_queue::push_background_report(
        db,
        &updated.session_id,
        &report,
        &updated.id,
        &updated.title,
    ) {
        Ok(entry) => (true, Some(entry.id), None),
        Err(error) => {
            let message = truncate_chars(&format!("report delivery failed: {error}"), 500);
            let _ = db.conn().execute(
                "UPDATE background_agents
                     SET last_error = CASE
                         WHEN last_error IS NULL THEN ?1
                         ELSE substr(last_error || '; ' || ?1, 1, 500)
                       END
                     WHERE id = ?2",
                params![message, id],
            );
            (false, None, Some(message))
        }
    };
    let agent = get(db, id)?.or(Some(updated));
    Ok(FinishRunResult {
        agent,
        report: Some(report),
        queued,
        queue_entry_id,
        queue_error,
    })
}

/// Fallback completion when a turn on a background internal session ends
/// through `session.endTurn` without an explicit runner finish (crash recovery,
/// abort, or an older client). If the runner already finished, `active_run`
/// is zero and this is a no-op.
pub fn finish_from_turn_end(
    db: &Database,
    internal_session_id: &str,
    status: &str,
    error_code: Option<&str>,
    now: i64,
) -> Result<FinishRunResult, BackgroundAgentError> {
    let Some(id) = agent_id_from_internal_session(internal_session_id) else {
        return Ok(FinishRunResult {
            agent: None,
            report: None,
            queued: false,
            queue_entry_id: None,
            queue_error: None,
        });
    };
    let Some(agent) = get(db, id)? else {
        return Ok(FinishRunResult {
            agent: None,
            report: None,
            queued: false,
            queue_entry_id: None,
            queue_error: None,
        });
    };
    finish_run(db, &agent.id, status, error_code, None, now)
}

/// Boot recovery: an in-flight run cannot survive the process. Mark it
/// interrupted, clear the in-flight guard, and reschedule from the trigger so
/// idle agents (including previously due ones) continue after restart.
pub fn recover(db: &Database, now: i64) -> Result<usize, BackgroundAgentError> {
    let tx = db.conn().unchecked_transaction()?;
    let active: Vec<(String, String, String, Option<String>)> = {
        let mut statement = tx.prepare(
            "SELECT id, status, trigger_kind, trigger_spec FROM background_agents WHERE active_run != 0",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for (id, status, kind, spec) in &active {
        let next_status = match status.as_str() {
            STATUS_FINISHED => STATUS_FINISHED,
            STATUS_PAUSED => STATUS_PAUSED,
            _ => STATUS_IDLE,
        };
        let next = if next_status == STATUS_IDLE {
            next_run_at(kind, spec.as_deref(), now)
        } else {
            None
        };
        tx.execute(
            "UPDATE background_agents
             SET status = ?1, active_run = 0, next_run_at = ?2,
                 last_error = COALESCE(last_error, 'BACKGROUND_AGENT_INTERRUPTED'),
                 updated_at = ?3
             WHERE id = ?4",
            params![next_status, next, now, id],
        )?;
    }
    tx.commit()?;
    Ok(active.len())
}

pub fn lookup_internal_session(
    db: &Database,
    internal_session_id: &str,
) -> Result<Option<BackgroundAgent>, BackgroundAgentError> {
    let Some(id) = agent_id_from_internal_session(internal_session_id) else {
        return Ok(None);
    };
    get(db, id)
}

mod tool;
mod trigger;

#[cfg(test)]
pub use tool::execute_tool_at;
pub use tool::{execute_tool, tool_definition};
pub use trigger::next_run_at;
use trigger::parse_trigger;

#[cfg(test)]
#[path = "background_agents_tests.rs"]
mod tests;
