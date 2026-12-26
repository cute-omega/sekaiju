//! Browser tool contract: validation, permission summaries, audit fields, and
//! result shaping for the shared sandbox browser.
//!
//! Electron main owns the BrowserWindow and CDP driver; host-core validates
//! the model-facing arguments, gates permissions and audit records, and
//! forwards a normalized request across the desktop bridge. Typed text is
//! masked in previews/audits, and page text is never logged.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::future::Future;
use std::pin::Pin;
use std::time::Instant;

pub const MAX_READ_PAGE_BYTES: usize = 20 * 1024;
pub const MAX_TYPE_CHARS: usize = 10_000;
pub const MAX_URL_CHARS: usize = 2_048;
pub const MAX_SELECTOR_CHARS: usize = 2_000;
const MAX_INLINE_IMAGE_BASE64_BYTES: usize = 14_000_000;

pub const AUTO_ALLOW_ACTIONS: &[&str] = &[
    "navigate",
    "back",
    "forward",
    "reload",
    "screenshot",
    "read_page",
];
pub const KNOWN_ACTIONS: &[&str] = &[
    "navigate",
    "back",
    "forward",
    "reload",
    "screenshot",
    "click",
    "type",
    "key",
    "read_page",
];

const MODIFIER_KEYS: &[&str] = &["ctrl", "shift", "alt", "meta"];
const NAMED_KEYS: &[&str] = &[
    "enter",
    "tab",
    "escape",
    "space",
    "backspace",
    "delete",
    "insert",
    "home",
    "end",
    "pageup",
    "pagedown",
    "up",
    "down",
    "left",
    "right",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BrowserRequest {
    Navigate {
        url: String,
    },
    Back,
    Forward,
    Reload,
    Screenshot,
    Click {
        #[serde(skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    Type {
        selector: String,
        text: String,
    },
    Key {
        combo: String,
    },
    ReadPage {
        format: String,
    },
}

impl BrowserRequest {
    pub fn action(&self) -> &'static str {
        match self {
            Self::Navigate { .. } => "navigate",
            Self::Back => "back",
            Self::Forward => "forward",
            Self::Reload => "reload",
            Self::Screenshot => "screenshot",
            Self::Click { .. } => "click",
            Self::Type { .. } => "type",
            Self::Key { .. } => "key",
            Self::ReadPage { .. } => "read_page",
        }
    }

    /// Read-only/navigation actions auto-allow through the permission gate.
    /// Click, type, and key always take the approval path.
    pub fn is_auto_allowed(&self) -> bool {
        AUTO_ALLOW_ACTIONS.contains(&self.action())
    }

    pub fn is_plan_safe(&self) -> bool {
        self.is_auto_allowed()
    }

    /// Normalized, non-sensitive description used in audit text and reasons.
    pub fn audit_fragment(&self) -> String {
        match self {
            Self::Navigate { url } => format!(" url=\"{url}\""),
            Self::Back | Self::Forward | Self::Reload | Self::Screenshot => String::new(),
            Self::Click { selector, text } => match (selector, text) {
                (Some(selector), _) => format!(" selector=\"{}\"", clip(selector, 120)),
                (_, Some(text)) => format!(" text=\"{}\"", clip(text, 120)),
                _ => String::new(),
            },
            Self::Type { selector, text } => format!(
                " selector=\"{}\" textLength={} textMask=\"{}\"",
                clip(selector, 120),
                text.chars().count(),
                mask_text(text)
            ),
            Self::Key { combo } => format!(" combo=\"{combo}\""),
            Self::ReadPage { format } => format!(" format={format}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct BrowserParseError {
    pub message: String,
}

impl BrowserParseError {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct BrowserExecutorError {
    pub code: String,
    pub message: String,
}

pub type BrowserExecutorFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Value, BrowserExecutorError>> + Send + 'a>>;

/// Transport boundary to the desktop BrowserWindow/CDP executor. Production
/// uses Electron main through the host notification bridge; tests inject a
/// deterministic fake.
pub trait BrowserExecutor: Send + Sync {
    fn execute<'a>(
        &'a self,
        sandbox_id: &'a str,
        request: &'a BrowserRequest,
    ) -> BrowserExecutorFuture<'a>;
}

pub struct BrowserOutcome {
    pub ok: bool,
    pub error_code: Option<String>,
    pub content: Value,
    pub duration_ms: u64,
}

fn clip(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let head: String = text.chars().take(max_chars).collect();
    format!("{head}…")
}

pub fn mask_text(text: &str) -> String {
    crate::computer::mask_text(text)
}

fn require_object(args: &Value) -> Result<&Map<String, Value>, BrowserParseError> {
    args.as_object()
        .ok_or_else(|| BrowserParseError::invalid("args must be an object"))
}

fn reject_extra(object: &Map<String, Value>, allowed: &[&str]) -> Result<(), BrowserParseError> {
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(BrowserParseError::invalid(format!(
                "unknown argument: {key}"
            )));
        }
    }
    Ok(())
}

fn require_string(
    object: &Map<String, Value>,
    name: &str,
    max_chars: usize,
) -> Result<String, BrowserParseError> {
    let value = object
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| BrowserParseError::invalid(format!("{name} must be a string")))?;
    if value.trim().is_empty() {
        return Err(BrowserParseError::invalid(format!(
            "{name} must not be empty"
        )));
    }
    if value.contains('\0') {
        return Err(BrowserParseError::invalid(format!(
            "{name} must not contain NUL"
        )));
    }
    if value.chars().count() > max_chars {
        return Err(BrowserParseError::invalid(format!(
            "{name} exceeds {max_chars} characters"
        )));
    }
    Ok(value.trim().to_string())
}

fn valid_http_url(raw: &str) -> bool {
    if raw.is_empty() || raw.chars().count() > MAX_URL_CHARS || raw.contains('\0') {
        return false;
    }
    if raw.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return false;
    }
    let Some((scheme, rest)) = raw.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() || authority.starts_with(':') {
        return false;
    }
    true
}

/// Parse and validate the model-facing `Browser` arguments.
pub fn parse_browser_args(args: &Value) -> Result<BrowserRequest, BrowserParseError> {
    let object = require_object(args)?;
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| BrowserParseError::invalid("action must be a string"))?;
    match action {
        "navigate" => {
            reject_extra(object, &["action", "url"])?;
            let url = object
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| BrowserParseError::invalid("url must be a string"))?
                .trim()
                .to_string();
            if !valid_http_url(&url) {
                return Err(BrowserParseError::invalid(
                    "url must be an http(s) URL without whitespace",
                ));
            }
            Ok(BrowserRequest::Navigate { url })
        }
        "back" => {
            reject_extra(object, &["action"])?;
            Ok(BrowserRequest::Back)
        }
        "forward" => {
            reject_extra(object, &["action"])?;
            Ok(BrowserRequest::Forward)
        }
        "reload" => {
            reject_extra(object, &["action"])?;
            Ok(BrowserRequest::Reload)
        }
        "screenshot" => {
            reject_extra(object, &["action"])?;
            Ok(BrowserRequest::Screenshot)
        }
        "click" => {
            reject_extra(object, &["action", "selector", "text"])?;
            let selector = object
                .get("selector")
                .filter(|value| !value.is_null())
                .map(|_| require_string(object, "selector", MAX_SELECTOR_CHARS))
                .transpose()?;
            let text = object
                .get("text")
                .filter(|value| !value.is_null())
                .map(|_| require_string(object, "text", MAX_SELECTOR_CHARS))
                .transpose()?;
            match (selector, text) {
                (Some(selector), None) => Ok(BrowserRequest::Click {
                    selector: Some(selector),
                    text: None,
                }),
                (None, Some(text)) => Ok(BrowserRequest::Click {
                    selector: None,
                    text: Some(text),
                }),
                _ => Err(BrowserParseError::invalid(
                    "click requires exactly one of selector or text",
                )),
            }
        }
        "type" => {
            reject_extra(object, &["action", "selector", "text"])?;
            let selector = require_string(object, "selector", MAX_SELECTOR_CHARS)?;
            let text = object
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| BrowserParseError::invalid("text must be a string"))?;
            if text.is_empty() {
                return Err(BrowserParseError::invalid("text must not be empty"));
            }
            if text.chars().count() > MAX_TYPE_CHARS {
                return Err(BrowserParseError::invalid(format!(
                    "text exceeds {MAX_TYPE_CHARS} characters"
                )));
            }
            if text.contains('\0') {
                return Err(BrowserParseError::invalid("text must not contain NUL"));
            }
            Ok(BrowserRequest::Type {
                selector,
                text: text.to_string(),
            })
        }
        "key" => {
            reject_extra(object, &["action", "combo"])?;
            let combo = object
                .get("combo")
                .and_then(Value::as_str)
                .ok_or_else(|| BrowserParseError::invalid("combo must be a string"))?;
            let combo = parse_browser_combo(combo).map_err(BrowserParseError::invalid)?;
            Ok(BrowserRequest::Key { combo })
        }
        "read_page" => {
            reject_extra(object, &["action", "format"])?;
            let format = object
                .get("format")
                .and_then(Value::as_str)
                .ok_or_else(|| BrowserParseError::invalid("format must be a string"))?;
            if !matches!(format, "text" | "links" | "dom") {
                return Err(BrowserParseError::invalid(
                    "format must be text, links, or dom",
                ));
            }
            Ok(BrowserRequest::ReadPage {
                format: format.to_string(),
            })
        }
        _ => Err(BrowserParseError::invalid(format!(
            "action must be one of {}",
            KNOWN_ACTIONS.join(", ")
        ))),
    }
}

/// Normalize a browser key chord into `modifier+...+key` spelling.
pub fn parse_browser_combo(combo: &str) -> Result<String, String> {
    if combo.trim().is_empty() {
        return Err("combo must not be empty".into());
    }
    let mut modifiers: Vec<String> = Vec::new();
    let mut key: Option<String> = None;
    for raw in combo.split('+') {
        let token = raw.trim().to_ascii_lowercase();
        if token.is_empty() {
            return Err("combo contains an empty key".into());
        }
        let normalized = match token.as_str() {
            "control" => "ctrl",
            "cmd" | "command" | "win" | "windows" => "meta",
            "esc" => "escape",
            "return" => "enter",
            "arrowup" => "up",
            "arrowdown" => "down",
            "arrowleft" => "left",
            "arrowright" => "right",
            other => other,
        };
        if MODIFIER_KEYS.contains(&normalized) {
            if modifiers.iter().any(|seen| seen == normalized) {
                return Err(format!("duplicate modifier: {normalized}"));
            }
            modifiers.push(normalized.to_string());
            continue;
        }
        if key.is_some() {
            return Err("only one non-modifier key may follow the modifiers".into());
        }
        if !is_allowed_browser_key(normalized) {
            return Err(format!("key is not allowed: {normalized}"));
        }
        key = Some(normalized.to_string());
    }
    let Some(key) = key else {
        return Err("combo must include a non-modifier key".into());
    };
    if modifiers.len() + 1 > 8 {
        return Err("combo has too many keys".into());
    }
    modifiers.push(key);
    Ok(modifiers.join("+"))
}

fn is_allowed_browser_key(key: &str) -> bool {
    if NAMED_KEYS.contains(&key) {
        return true;
    }
    if let Some(rest) = key.strip_prefix('f') {
        if let Ok(number) = rest.parse::<u8>() {
            return (1..=24).contains(&number) && !rest.starts_with('0');
        }
    }
    key.chars().count() == 1
        && key
            .chars()
            .all(|ch| ch.is_ascii_graphic() && !ch.is_ascii_uppercase())
}

fn audit_action_from_invalid_args(args: &Value) -> (String, String) {
    let Some(object) = args.as_object() else {
        return ("unknown".into(), String::new());
    };
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .filter(|action| KNOWN_ACTIONS.contains(action))
        .unwrap_or("unknown")
        .to_string();
    let fragment = if action == "type" {
        object
            .get("text")
            .and_then(Value::as_str)
            .map(|text| {
                format!(
                    " textLength={} textMask=\"{}\"",
                    text.chars().count(),
                    mask_text(text)
                )
            })
            .unwrap_or_default()
    } else if action == "click" {
        match (
            object.get("selector").and_then(Value::as_str),
            object.get("text").and_then(Value::as_str),
        ) {
            (Some(selector), _) => format!(" selector=\"{}\"", clip(selector, 120)),
            (_, Some(text)) => format!(" text=\"{}\"", clip(text, 120)),
            _ => String::new(),
        }
    } else {
        String::new()
    };
    (action, fragment)
}

pub fn audit_text_for_args(
    args: &Value,
    ok: bool,
    duration_ms: u64,
    error_code: Option<&str>,
) -> String {
    let (action, fragment) = match parse_browser_args(args) {
        Ok(request) => (request.action().to_string(), request.audit_fragment()),
        Err(_) => audit_action_from_invalid_args(args),
    };
    let result = if ok { "ok" } else { "failed" };
    let code = error_code
        .filter(|code| !code.is_empty())
        .map(|code| format!(" code={code}"))
        .unwrap_or_default();
    format!("Browser action={action}{fragment} result={result}{code} durationMs={duration_ms}")
}

pub fn failure_content(args: &Value, code: &str, message: &str, duration_ms: u64) -> Value {
    json!({
        "error": message,
        "code": code,
        "text": audit_text_for_args(args, false, duration_ms, Some(code)),
    })
}

/// Sanitized replacement for model args in permission previews.
pub fn permission_preview(args: &Value) -> Value {
    match parse_browser_args(args) {
        Ok(request) => match &request {
            BrowserRequest::Type { selector, text } => json!({
                "action": "type",
                "selector": selector,
                "textLength": text.chars().count(),
                "textMask": mask_text(text),
            }),
            other => {
                serde_json::to_value(other).unwrap_or_else(|_| json!({"action": other.action()}))
            }
        },
        Err(_) => {
            let (action, _) = audit_action_from_invalid_args(args);
            if action == "type" {
                let text = args.get("text").and_then(Value::as_str).unwrap_or("");
                let selector = args.get("selector").and_then(Value::as_str).unwrap_or("");
                json!({
                    "action": "type",
                    "selector": selector,
                    "textLength": text.chars().count(),
                    "textMask": mask_text(text),
                })
            } else {
                json!({ "action": action })
            }
        }
    }
}

pub fn permission_reason(args: &Value) -> String {
    match parse_browser_args(args) {
        Ok(request) => format!(
            "Browser action requires approval: action={}{}",
            request.action(),
            request.audit_fragment()
        ),
        Err(_) => "Browser action requires approval".into(),
    }
}

pub fn audit_fields(args: &Value, ok: bool, duration_ms: u64, error_code: Option<&str>) -> Value {
    let mut fields = Map::new();
    match parse_browser_args(args) {
        Ok(request) => {
            fields.insert("action".into(), json!(request.action()));
            match &request {
                BrowserRequest::Navigate { url } => {
                    fields.insert("url".into(), json!(url));
                }
                BrowserRequest::Click { selector, text } => {
                    if let Some(selector) = selector {
                        fields.insert("selector".into(), json!(selector));
                    }
                    if let Some(text) = text {
                        fields.insert("text".into(), json!(text));
                    }
                }
                BrowserRequest::Type { selector, text } => {
                    fields.insert("selector".into(), json!(selector));
                    fields.insert("textLength".into(), json!(text.chars().count()));
                    fields.insert("textMask".into(), json!(mask_text(text)));
                }
                BrowserRequest::Key { combo } => {
                    fields.insert("combo".into(), json!(combo));
                }
                BrowserRequest::ReadPage { format } => {
                    fields.insert("format".into(), json!(format));
                }
                BrowserRequest::Back
                | BrowserRequest::Forward
                | BrowserRequest::Reload
                | BrowserRequest::Screenshot => {}
            }
        }
        Err(_) => {
            let (action, _) = audit_action_from_invalid_args(args);
            fields.insert("action".into(), json!(action));
        }
    }
    fields.insert("ok".into(), json!(ok));
    fields.insert("durationMs".into(), json!(duration_ms));
    if let Some(code) = error_code {
        fields.insert("errorCode".into(), json!(code));
    }
    Value::Object(fields)
}

/// Bound page text to `MAX_READ_PAGE_BYTES` bytes (UTF-8 safe) and mark it
/// when cut.
pub fn truncate_page_content(text: &str) -> (String, bool) {
    if text.len() <= MAX_READ_PAGE_BYTES {
        return (text.to_string(), false);
    }
    const MARKER: &str = "\n… [truncated]";
    let budget = MAX_READ_PAGE_BYTES.saturating_sub(MARKER.len());
    let mut end = 0usize;
    for (idx, ch) in text.char_indices() {
        let next = idx + ch.len_utf8();
        if next > budget {
            break;
        }
        end = next;
    }
    let mut out = String::with_capacity(end + MARKER.len());
    out.push_str(&text[..end]);
    out.push_str(MARKER);
    (out, true)
}

fn attach_url_title(content: &mut Map<String, Value>, result: &Map<String, Value>) {
    for key in ["url", "title"] {
        if let Some(value) = result.get(key).filter(|value| value.is_string()) {
            content.insert(key.into(), value.clone());
        }
    }
}

fn screenshot_outcome(
    _request: &BrowserRequest,
    result: Value,
    duration_ms: u64,
) -> BrowserOutcome {
    let Value::Object(object) = result else {
        return BrowserOutcome {
            ok: false,
            error_code: Some("TOOL_FAILED".into()),
            content: json!({
                "error": "browser executor returned no screenshot payload",
                "code": "TOOL_FAILED",
                "text": format!("Browser action=screenshot result=failed code=TOOL_FAILED durationMs={duration_ms}"),
            }),
            duration_ms,
        };
    };
    let Some(data) = object.get("data").and_then(Value::as_str) else {
        return BrowserOutcome {
            ok: false,
            error_code: Some("TOOL_FAILED".into()),
            content: json!({
                "error": "browser executor returned no screenshot data",
                "code": "TOOL_FAILED",
                "text": format!("Browser action=screenshot result=failed code=TOOL_FAILED durationMs={duration_ms}"),
            }),
            duration_ms,
        };
    };
    let mime = object
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or("image/jpeg");
    if data.is_empty()
        || data.len() > MAX_INLINE_IMAGE_BASE64_BYTES
        || !matches!(mime, "image/jpeg" | "image/png")
    {
        return BrowserOutcome {
            ok: false,
            error_code: Some("TOOL_FAILED".into()),
            content: json!({
                "error": "browser screenshot payload is invalid or too large",
                "code": "TOOL_FAILED",
                "text": format!("Browser action=screenshot result=failed code=TOOL_FAILED durationMs={duration_ms}"),
            }),
            duration_ms,
        };
    }
    let mut content = Map::new();
    content.insert("action".into(), json!("screenshot"));
    attach_url_title(&mut content, &object);
    content.insert(
        "text".into(),
        json!(format!(
            "Browser action=screenshot result=ok durationMs={duration_ms}"
        )),
    );
    content.insert("images".into(), json!([{ "data": data, "mimeType": mime }]));
    BrowserOutcome {
        ok: true,
        error_code: None,
        content: Value::Object(content),
        duration_ms,
    }
}

fn read_page_outcome(format: &str, result: Value, duration_ms: u64) -> BrowserOutcome {
    let Some(object) = result.as_object() else {
        return BrowserOutcome {
            ok: false,
            error_code: Some("TOOL_FAILED".into()),
            content: json!({
                "error": "browser executor returned no page content",
                "code": "TOOL_FAILED",
                "text": format!("Browser action=read_page format={format} result=failed code=TOOL_FAILED durationMs={duration_ms}"),
            }),
            duration_ms,
        };
    };
    let raw = object
        .get("content")
        .and_then(Value::as_str)
        .or_else(|| object.get("text").and_then(Value::as_str));
    let Some(raw) = raw else {
        return BrowserOutcome {
            ok: false,
            error_code: Some("TOOL_FAILED".into()),
            content: json!({
                "error": "browser executor returned no page content",
                "code": "TOOL_FAILED",
                "text": format!("Browser action=read_page format={format} result=failed code=TOOL_FAILED durationMs={duration_ms}"),
            }),
            duration_ms,
        };
    };
    let (content_text, truncated) = truncate_page_content(raw);
    let mut content = Map::new();
    content.insert("action".into(), json!("read_page"));
    content.insert("format".into(), json!(format));
    attach_url_title(&mut content, object);
    content.insert("content".into(), json!(content_text));
    content.insert("truncated".into(), json!(truncated));
    content.insert(
        "text".into(),
        json!(format!(
            "Browser action=read_page format={format} truncated={truncated} result=ok durationMs={duration_ms}"
        )),
    );
    BrowserOutcome {
        ok: true,
        error_code: None,
        content: Value::Object(content),
        duration_ms,
    }
}

fn generic_outcome(request: &BrowserRequest, result: Value, duration_ms: u64) -> BrowserOutcome {
    let mut content = match result {
        Value::Object(object) => object,
        Value::Null => Map::new(),
        other => {
            let mut object = Map::new();
            object.insert("result".into(), other);
            object
        }
    };
    content.insert("action".into(), json!(request.action()));
    content.insert(
        "text".into(),
        json!(format!(
            "Browser action={}{} result=ok durationMs={duration_ms}",
            request.action(),
            request.audit_fragment()
        )),
    );
    BrowserOutcome {
        ok: true,
        error_code: None,
        content: Value::Object(content),
        duration_ms,
    }
}

pub async fn execute_browser_request(
    executor: &dyn BrowserExecutor,
    sandbox_id: &str,
    request: &BrowserRequest,
) -> BrowserOutcome {
    let started = Instant::now();
    match executor.execute(sandbox_id, request).await {
        Err(error) => {
            let duration_ms = started.elapsed().as_millis() as u64;
            let code = if error.code.is_empty() {
                "TOOL_FAILED".to_string()
            } else {
                error.code
            };
            let message = if error.message.is_empty() {
                "browser action failed".to_string()
            } else {
                error.message
            };
            let args = serde_json::to_value(request).unwrap_or_else(|_| json!({}));
            BrowserOutcome {
                ok: false,
                error_code: Some(code.clone()),
                content: failure_content(&args, &code, &message, duration_ms),
                duration_ms,
            }
        }
        Ok(result) => {
            let duration_ms = started.elapsed().as_millis() as u64;
            match request {
                BrowserRequest::Screenshot => screenshot_outcome(request, result, duration_ms),
                BrowserRequest::ReadPage { format } => {
                    read_page_outcome(format, result, duration_ms)
                }
                other => generic_outcome(other, result, duration_ms),
            }
        }
    }
}

#[cfg(test)]
mod tests;
