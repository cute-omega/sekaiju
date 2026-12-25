//! Computer-use tool contract, validation, audit summaries, and execution.
//!
//! The model-facing arguments are validated here in host-core and normalized
//! into a `ComputerRequest` that Electron main forwards to the Windows helper.
//! Raw typed text never enters audit records, permission previews, or logs.

pub mod png;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::time::Instant;

pub const MAX_TYPE_CHARS: usize = 2_000;
pub const MAX_WAIT_MS: u64 = 10_000;
pub const MAX_INLINE_IMAGE_BYTES: usize = 10_000_000;
pub const MAX_INLINE_IMAGE_WIDTH: u32 = 1280;

pub const PLAN_SAFE_ACTIONS: &[&str] = &["screenshot", "list_windows", "wait"];

const KNOWN_ACTIONS: &[&str] = &[
    "screenshot",
    "list_windows",
    "move",
    "click",
    "drag",
    "scroll",
    "type",
    "key",
    "wait",
];

const MODIFIER_KEYS: &[&str] = &["ctrl", "shift", "alt", "win"];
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
    "capslock",
    "numlock",
    "printscreen",
    "pause",
];

#[derive(Debug, Clone, PartialEq)]
pub enum ComputerDisplay {
    All,
    Number(u32),
}

impl Serialize for ComputerDisplay {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::All => serializer.serialize_str("all"),
            Self::Number(index) => serializer.serialize_u32(*index),
        }
    }
}

impl<'de> Deserialize<'de> for ComputerDisplay {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        match value {
            Value::String(text) if text == "all" => Ok(Self::All),
            Value::Number(number) => number
                .as_u64()
                .filter(|value| *value <= u32::MAX as u64)
                .map(|value| Self::Number(value as u32))
                .ok_or_else(|| {
                    serde::de::Error::custom("display must be 'all' or a non-negative integer")
                }),
            _ => Err(serde::de::Error::custom(
                "display must be 'all' or a non-negative integer",
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

impl MouseButton {
    fn parse(value: &Value) -> Result<Self, ComputerParseError> {
        match value.as_str() {
            Some("left") => Ok(Self::Left),
            Some("right") => Ok(Self::Right),
            Some("middle") => Ok(Self::Middle),
            _ => Err(ComputerParseError::invalid(
                "button must be left, right, or middle",
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Region {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ComputerRequest {
    Screenshot {
        display: ComputerDisplay,
        #[serde(skip_serializing_if = "Option::is_none")]
        region: Option<Region>,
    },
    ListWindows,
    Move {
        x: i32,
        y: i32,
    },
    Click {
        #[serde(skip_serializing_if = "Option::is_none")]
        x: Option<i32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        y: Option<i32>,
        button: MouseButton,
        count: u8,
    },
    Drag {
        #[serde(rename = "fromX")]
        from_x: i32,
        #[serde(rename = "fromY")]
        from_y: i32,
        #[serde(rename = "toX")]
        to_x: i32,
        #[serde(rename = "toY")]
        to_y: i32,
        button: MouseButton,
    },
    Scroll {
        #[serde(skip_serializing_if = "Option::is_none")]
        x: Option<i32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        y: Option<i32>,
        #[serde(rename = "deltaY")]
        delta_y: i32,
    },
    Type {
        text: String,
    },
    Key {
        keys: Vec<String>,
    },
    Wait {
        ms: u64,
    },
}

impl ComputerRequest {
    pub fn action(&self) -> &'static str {
        match self {
            Self::Screenshot { .. } => "screenshot",
            Self::ListWindows => "list_windows",
            Self::Move { .. } => "move",
            Self::Click { .. } => "click",
            Self::Drag { .. } => "drag",
            Self::Scroll { .. } => "scroll",
            Self::Type { .. } => "type",
            Self::Key { .. } => "key",
            Self::Wait { .. } => "wait",
        }
    }

    pub fn is_plan_safe(&self) -> bool {
        matches!(
            self,
            Self::Screenshot { .. } | Self::ListWindows | Self::Wait { .. }
        )
    }

    /// Normalized, non-sensitive description used in audit text and reasons.
    pub fn audit_fragment(&self) -> String {
        match self {
            Self::Screenshot { display, region } => {
                let mut out = match display {
                    ComputerDisplay::All => " display=all".to_string(),
                    ComputerDisplay::Number(index) => format!(" display={index}"),
                };
                if let Some(region) = region {
                    out.push_str(&format!(
                        " region={},{} {}x{}",
                        region.x, region.y, region.w, region.h
                    ));
                }
                out
            }
            Self::ListWindows => String::new(),
            Self::Move { x, y } => format!(" x={x} y={y}"),
            Self::Click {
                x,
                y,
                button,
                count,
            } => {
                let position = match (x, y) {
                    (Some(x), Some(y)) => format!(" x={x} y={y}"),
                    _ => " at=cursor".to_string(),
                };
                format!("{position} button={} count={count}", button_name(*button))
            }
            Self::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
                button,
            } => format!(
                " from={from_x},{from_y} to={to_x},{to_y} button={}",
                button_name(*button)
            ),
            Self::Scroll { x, y, delta_y } => {
                let position = match (x, y) {
                    (Some(x), Some(y)) => format!(" x={x} y={y}"),
                    _ => " at=cursor".to_string(),
                };
                format!("{position} deltaY={delta_y}")
            }
            Self::Type { text } => {
                format!(
                    " textLength={} textMask=\"{}\"",
                    text.chars().count(),
                    mask_text(text)
                )
            }
            Self::Key { keys } => format!(" keys={}", keys.join("+")),
            Self::Wait { ms } => format!(" ms={ms}"),
        }
    }
}

fn button_name(button: MouseButton) -> &'static str {
    match button {
        MouseButton::Left => "left",
        MouseButton::Right => "right",
        MouseButton::Middle => "middle",
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ComputerParseError {
    pub message: String,
}

impl ComputerParseError {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ComputerExecutorError {
    pub code: String,
    pub message: String,
}

pub type ComputerExecutorFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Value, ComputerExecutorError>> + Send + 'a>>;

/// Transport boundary to the desktop executor. Production uses Electron main
/// through the host notification bridge; tests inject a deterministic fake.
pub trait ComputerExecutor: Send + Sync {
    fn execute<'a>(&'a self, request: &'a ComputerRequest) -> ComputerExecutorFuture<'a>;
}

pub struct ComputerOutcome {
    pub ok: bool,
    pub error_code: Option<String>,
    pub content: Value,
    pub duration_ms: u64,
}

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn require_object<'a>(args: &'a Value) -> Result<&'a Map<String, Value>, ComputerParseError> {
    args.as_object()
        .ok_or_else(|| ComputerParseError::invalid("args must be an object"))
}

fn reject_extra(object: &Map<String, Value>, allowed: &[&str]) -> Result<(), ComputerParseError> {
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(ComputerParseError::invalid(format!(
                "unknown argument: {key}"
            )));
        }
    }
    Ok(())
}

fn require_i32(value: Option<&Value>, name: &str) -> Result<i32, ComputerParseError> {
    let value = value.ok_or_else(|| ComputerParseError::invalid(format!("{name} is required")))?;
    let number = value
        .as_i64()
        .ok_or_else(|| ComputerParseError::invalid(format!("{name} must be an integer")))?;
    i32::try_from(number)
        .map_err(|_| ComputerParseError::invalid(format!("{name} is out of range")))
}

fn optional_i32(value: Option<&Value>, name: &str) -> Result<Option<i32>, ComputerParseError> {
    match value {
        None => Ok(None),
        Some(value) if value.is_null() => Err(ComputerParseError::invalid(format!(
            "{name} must be an integer"
        ))),
        Some(value) => require_i32(Some(value), name).map(Some),
    }
}

fn optional_coords(
    object: &Map<String, Value>,
) -> Result<(Option<i32>, Option<i32>), ComputerParseError> {
    let x = optional_i32(object.get("x"), "x")?;
    let y = optional_i32(object.get("y"), "y")?;
    match (x, y) {
        (Some(_), None) | (None, Some(_)) => Err(ComputerParseError::invalid(
            "x and y must be provided together",
        )),
        _ => Ok((x, y)),
    }
}

fn parse_region(value: &Value) -> Result<Region, ComputerParseError> {
    let object = value
        .as_object()
        .ok_or_else(|| ComputerParseError::invalid("region must be an object"))?;
    reject_extra(object, &["x", "y", "w", "h"])?;
    let region = Region {
        x: require_i32(object.get("x"), "region.x")?,
        y: require_i32(object.get("y"), "region.y")?,
        w: require_i32(object.get("w"), "region.w")?,
        h: require_i32(object.get("h"), "region.h")?,
    };
    if region.w <= 0 || region.h <= 0 {
        return Err(ComputerParseError::invalid(
            "region.w and region.h must be positive",
        ));
    }
    Ok(region)
}

/// Parse and validate the model-facing `Computer` arguments.
pub fn parse_computer_args(args: &Value) -> Result<ComputerRequest, ComputerParseError> {
    let object = require_object(args)?;
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| ComputerParseError::invalid("action must be a string"))?;
    match action {
        "screenshot" => {
            reject_extra(object, &["action", "display", "region"])?;
            let display = match object.get("display") {
                None => ComputerDisplay::All,
                Some(Value::String(text)) if text == "all" => ComputerDisplay::All,
                Some(Value::Number(number)) => {
                    let index = number.as_u64().ok_or_else(|| {
                        ComputerParseError::invalid(
                            "display must be 'all' or a non-negative integer",
                        )
                    })?;
                    if index > u32::MAX as u64 {
                        return Err(ComputerParseError::invalid("display is out of range"));
                    }
                    ComputerDisplay::Number(index as u32)
                }
                Some(_) => {
                    return Err(ComputerParseError::invalid(
                        "display must be 'all' or a non-negative integer",
                    ))
                }
            };
            let region = match object.get("region") {
                None => None,
                Some(Value::Null) => {
                    return Err(ComputerParseError::invalid("region must be an object"))
                }
                Some(value) => Some(parse_region(value)?),
            };
            Ok(ComputerRequest::Screenshot { display, region })
        }
        "list_windows" => {
            reject_extra(object, &["action"])?;
            Ok(ComputerRequest::ListWindows)
        }
        "move" => {
            reject_extra(object, &["action", "x", "y"])?;
            Ok(ComputerRequest::Move {
                x: require_i32(object.get("x"), "x")?,
                y: require_i32(object.get("y"), "y")?,
            })
        }
        "click" => {
            reject_extra(object, &["action", "x", "y", "button", "count"])?;
            let (x, y) = optional_coords(object)?;
            let button = match object.get("button") {
                None => MouseButton::Left,
                Some(value) => MouseButton::parse(value)?,
            };
            let count = match object.get("count") {
                None => 1u8,
                Some(value) => {
                    let count = value.as_i64().ok_or_else(|| {
                        ComputerParseError::invalid("count must be an integer from 1 to 3")
                    })?;
                    if !(1..=3).contains(&count) {
                        return Err(ComputerParseError::invalid(
                            "count must be an integer from 1 to 3",
                        ));
                    }
                    count as u8
                }
            };
            Ok(ComputerRequest::Click {
                x,
                y,
                button,
                count,
            })
        }
        "drag" => {
            reject_extra(
                object,
                &["action", "fromX", "fromY", "toX", "toY", "button"],
            )?;
            let button = match object.get("button") {
                None => MouseButton::Left,
                Some(value) => MouseButton::parse(value)?,
            };
            Ok(ComputerRequest::Drag {
                from_x: require_i32(object.get("fromX"), "fromX")?,
                from_y: require_i32(object.get("fromY"), "fromY")?,
                to_x: require_i32(object.get("toX"), "toX")?,
                to_y: require_i32(object.get("toY"), "toY")?,
                button,
            })
        }
        "scroll" => {
            reject_extra(object, &["action", "x", "y", "deltaY"])?;
            let (x, y) = optional_coords(object)?;
            Ok(ComputerRequest::Scroll {
                x,
                y,
                delta_y: require_i32(object.get("deltaY"), "deltaY")?,
            })
        }
        "type" => {
            reject_extra(object, &["action", "text"])?;
            let text = object
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| ComputerParseError::invalid("text must be a string"))?;
            if text.is_empty() {
                return Err(ComputerParseError::invalid("text must not be empty"));
            }
            if text.chars().count() > MAX_TYPE_CHARS {
                return Err(ComputerParseError::invalid(format!(
                    "text exceeds {MAX_TYPE_CHARS} characters"
                )));
            }
            if text.contains('\0') {
                return Err(ComputerParseError::invalid("text must not contain NUL"));
            }
            Ok(ComputerRequest::Type {
                text: text.to_string(),
            })
        }
        "key" => {
            reject_extra(object, &["action", "combo"])?;
            let combo = object
                .get("combo")
                .and_then(Value::as_str)
                .ok_or_else(|| ComputerParseError::invalid("combo must be a string"))?;
            Ok(ComputerRequest::Key {
                keys: parse_key_combo(combo).map_err(ComputerParseError::invalid)?,
            })
        }
        "wait" => {
            reject_extra(object, &["action", "ms"])?;
            let value = object
                .get("ms")
                .ok_or_else(|| ComputerParseError::invalid("ms is required"))?;
            let ms = value
                .as_u64()
                .ok_or_else(|| ComputerParseError::invalid("ms must be a non-negative integer"))?;
            if ms > MAX_WAIT_MS {
                return Err(ComputerParseError::invalid(format!(
                    "ms must be at most {MAX_WAIT_MS}"
                )));
            }
            Ok(ComputerRequest::Wait { ms })
        }
        _ => Err(ComputerParseError::invalid(format!(
            "action must be one of {}",
            KNOWN_ACTIONS.join(", ")
        ))),
    }
}

/// Parse a key combo into normalized key names. Modifiers must precede one
/// non-modifier key, e.g. `ctrl+shift+s` -> `["ctrl","shift","s"]`.
pub fn parse_key_combo(combo: &str) -> Result<Vec<String>, String> {
    if combo.trim().is_empty() {
        return Err("combo must not be empty".into());
    }
    let mut keys = Vec::new();
    let mut seen_modifiers = Vec::new();
    for raw in combo.split('+') {
        let token = raw.trim().to_ascii_lowercase();
        if token.is_empty() {
            return Err("combo contains an empty key".into());
        }
        let normalized = match token.as_str() {
            "control" => "ctrl",
            "esc" => "escape",
            "return" => "enter",
            other => other,
        };
        if MODIFIER_KEYS.contains(&normalized) {
            if seen_modifiers.iter().any(|seen| seen == normalized) {
                return Err(format!("duplicate modifier: {normalized}"));
            }
            seen_modifiers.push(normalized.to_string());
            keys.push(normalized.to_string());
            continue;
        }
        if keys.len() != seen_modifiers.len() {
            return Err("only one non-modifier key may follow the modifiers".into());
        }
        if !is_allowed_key(normalized) {
            return Err(format!("key is not allowed: {normalized}"));
        }
        keys.push(normalized.to_string());
    }
    if keys.is_empty() || keys.len() == seen_modifiers.len() {
        return Err("combo must include a non-modifier key".into());
    }
    if keys.len() > 8 {
        return Err("combo has too many keys".into());
    }
    Ok(keys)
}

fn is_allowed_key(key: &str) -> bool {
    if NAMED_KEYS.contains(&key) {
        return true;
    }
    if let Some(rest) = key.strip_prefix('f') {
        if let Ok(number) = rest.parse::<u8>() {
            return (1..=24).contains(&number) && !rest.starts_with('0');
        }
    }
    key.len() == 1
        && key
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// Mask typed text for audit and permission previews. Inputs of six or fewer
/// characters reveal nothing; longer inputs keep only a 3+3 character preview.
pub fn mask_text(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= 6 {
        return "***".into();
    }
    let head: String = chars.iter().take(3).collect();
    let tail: String = chars.iter().skip(chars.len() - 3).collect();
    format!("{head}…{tail}")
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
    } else if action == "key" {
        object
            .get("combo")
            .and_then(Value::as_str)
            .and_then(|combo| parse_key_combo(combo).ok())
            .map(|keys| format!(" keys={}", keys.join("+")))
            .unwrap_or_default()
    } else if action == "move" {
        match (
            object.get("x").and_then(Value::as_i64),
            object.get("y").and_then(Value::as_i64),
        ) {
            (Some(x), Some(y)) => format!(" x={x} y={y}"),
            _ => String::new(),
        }
    } else {
        String::new()
    };
    (action, fragment)
}

/// Build the human-readable audit line for any outcome, including validation
/// errors and permission refusals where no normalized request exists.
pub fn audit_text_for_args(
    args: &Value,
    ok: bool,
    duration_ms: u64,
    error_code: Option<&str>,
) -> String {
    let (action, fragment) = match parse_computer_args(args) {
        Ok(request) => (request.action().to_string(), request.audit_fragment()),
        Err(_) => audit_action_from_invalid_args(args),
    };
    let result = if ok { "ok" } else { "failed" };
    let code = error_code
        .filter(|code| !code.is_empty())
        .map(|code| format!(" code={code}"))
        .unwrap_or_default();
    format!("Computer action={action}{fragment} result={result}{code} durationMs={duration_ms}")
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
    match parse_computer_args(args) {
        Ok(request) => match request {
            ComputerRequest::Type { text } => json!({
                "action": "type",
                "textLength": text.chars().count(),
                "textMask": mask_text(&text),
            }),
            other => {
                serde_json::to_value(&other).unwrap_or_else(|_| json!({"action": other.action()}))
            }
        },
        Err(_) => {
            let (action, _) = audit_action_from_invalid_args(args);
            if action == "type" {
                let text = args.get("text").and_then(Value::as_str).unwrap_or("");
                json!({
                    "action": "type",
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
    match parse_computer_args(args) {
        Ok(request) => format!(
            "Computer control requires approval: action={}{}",
            request.action(),
            request.audit_fragment()
        ),
        Err(_) => "Computer control requires approval".into(),
    }
}

/// Safe audit fields for the `tool_execute` / `tool_denied` audit records.
pub fn audit_fields(args: &Value, ok: bool, duration_ms: u64, error_code: Option<&str>) -> Value {
    let mut fields = Map::new();
    match parse_computer_args(args) {
        Ok(request) => {
            fields.insert("action".into(), json!(request.action()));
            match &request {
                ComputerRequest::Screenshot { display, region } => {
                    fields.insert("display".into(), json!(display));
                    if let Some(region) = region {
                        fields.insert("region".into(), json!(region));
                    }
                }
                ComputerRequest::Move { x, y } => {
                    fields.insert("x".into(), json!(x));
                    fields.insert("y".into(), json!(y));
                }
                ComputerRequest::Click {
                    x,
                    y,
                    button,
                    count,
                } => {
                    if let (Some(x), Some(y)) = (x, y) {
                        fields.insert("x".into(), json!(x));
                        fields.insert("y".into(), json!(y));
                    }
                    fields.insert("button".into(), json!(button));
                    fields.insert("count".into(), json!(count));
                }
                ComputerRequest::Drag {
                    from_x,
                    from_y,
                    to_x,
                    to_y,
                    button,
                } => {
                    fields.insert(
                        "coordinates".into(),
                        json!({"fromX": from_x, "fromY": from_y, "toX": to_x, "toY": to_y}),
                    );
                    fields.insert("button".into(), json!(button));
                }
                ComputerRequest::Scroll { x, y, delta_y } => {
                    if let (Some(x), Some(y)) = (x, y) {
                        fields.insert("x".into(), json!(x));
                        fields.insert("y".into(), json!(y));
                    }
                    fields.insert("deltaY".into(), json!(delta_y));
                }
                ComputerRequest::Type { text } => {
                    fields.insert("textLength".into(), json!(text.chars().count()));
                    fields.insert("textMask".into(), json!(mask_text(text)));
                }
                ComputerRequest::Key { keys } => {
                    fields.insert("keys".into(), json!(keys));
                }
                ComputerRequest::Wait { ms } => {
                    fields.insert("ms".into(), json!(ms));
                }
                ComputerRequest::ListWindows => {}
            }
        }
        Err(_) => {
            let (action, fragment) = audit_action_from_invalid_args(args);
            fields.insert("action".into(), json!(action));
            if !fragment.is_empty() {
                fields.insert("fragment".into(), json!(fragment.trim()));
            }
        }
    }
    fields.insert("ok".into(), json!(ok));
    fields.insert("durationMs".into(), json!(duration_ms));
    if let Some(code) = error_code {
        fields.insert("errorCode".into(), json!(code));
    }
    Value::Object(fields)
}

fn error_content_from_executor(
    request: &ComputerRequest,
    error: ComputerExecutorError,
    duration_ms: u64,
) -> Value {
    let mut content = json!({
        "error": error.message,
        "code": error.code,
        "text": format!(
            "Computer action={}{} result=failed code={} durationMs={}",
            request.action(),
            request.audit_fragment(),
            error.code,
            duration_ms
        ),
    });
    if let Some(object) = content.as_object_mut() {
        object.insert("action".into(), json!(request.action()));
    }
    content
}

fn finish_screenshot(
    request: &ComputerRequest,
    result: Value,
    scratch_root: Option<&Path>,
    started: Instant,
) -> ComputerOutcome {
    let fail = |code: &str, message: &str| {
        let duration_ms = started.elapsed().as_millis() as u64;
        ComputerOutcome {
            ok: false,
            error_code: Some(code.into()),
            content: failure_content(
                &serde_json::to_value(request).unwrap_or_else(|_| json!({"action":"screenshot"})),
                code,
                message,
                duration_ms,
            ),
            duration_ms,
        }
    };
    let Some(object) = result.as_object() else {
        return fail(
            "TOOL_FAILED",
            "desktop executor returned no screenshot payload",
        );
    };
    let Some(encoded) = object.get("pngBase64").and_then(Value::as_str) else {
        return fail(
            "TOOL_FAILED",
            "desktop executor returned no screenshot data",
        );
    };
    // Keep accepted transport frames below the stdio line cap while allowing
    // high-resolution PNGs to reach the scaling step instead of failing here.
    if encoded.len() > 48 * 1024 * 1024 {
        return fail(
            "TOOL_FAILED",
            "screenshot payload exceeds the transport limit before scaling",
        );
    }
    let bytes = match base64::engine::general_purpose::STANDARD.decode(encoded) {
        Ok(bytes) => bytes,
        Err(_) => return fail("TOOL_FAILED", "screenshot payload is not valid base64"),
    };
    let (width, height) = match png::read_png_dimensions(&bytes) {
        Ok(dimensions) => dimensions,
        Err(error) => return fail("TOOL_FAILED", &error),
    };
    let Some(scratch_root) = scratch_root else {
        return fail("TOOL_FAILED", "session scratch directory is unavailable");
    };
    let screenshot_dir = scratch_root.join("computer");
    if let Err(error) = std::fs::create_dir_all(&screenshot_dir) {
        return fail(
            "TOOL_FAILED",
            &format!("could not create screenshot scratch directory: {error}"),
        );
    }
    let scratch_path: PathBuf =
        screenshot_dir.join(format!("screenshot-{}.png", uuid::Uuid::new_v4()));
    if let Err(error) = std::fs::write(&scratch_path, &bytes) {
        return fail(
            "TOOL_FAILED",
            &format!("could not write screenshot to scratch: {error}"),
        );
    }
    let fitted =
        match png::fit_png_to_limits(&bytes, MAX_INLINE_IMAGE_BYTES, MAX_INLINE_IMAGE_WIDTH) {
            Ok(fitted) => fitted,
            Err(error) => {
                return fail(
                    "TOOL_FAILED",
                    &format!("screenshot could not be scaled for inline delivery: {error}"),
                )
            }
        };
    let data = base64::engine::general_purpose::STANDARD.encode(&fitted.bytes);
    let duration_ms = started.elapsed().as_millis() as u64;
    let display = match request {
        ComputerRequest::Screenshot { display, .. } => display.clone(),
        _ => ComputerDisplay::All,
    };
    let display_value = serde_json::to_value(&display).unwrap_or_else(|_| json!("all"));
    let display_count = object.get("displayCount").cloned();
    let scratch_display = scratch_path.to_string_lossy().to_string();
    let scaled_suffix = if fitted.scaled {
        format!(" inline={}x{} scaled=true", fitted.width, fitted.height)
    } else {
        format!(" inline={}x{} scaled=false", fitted.width, fitted.height)
    };
    let text = format!(
        "Computer action={}{} size={}x{}{} scratch={} result=ok durationMs={}",
        request.action(),
        request.audit_fragment(),
        width,
        height,
        scaled_suffix,
        scratch_display,
        duration_ms
    );
    let mut content = Map::new();
    content.insert("text".into(), json!(text));
    content.insert(
        "images".into(),
        json!([{ "data": data, "mimeType": "image/png" }]),
    );
    content.insert("width".into(), json!(width));
    content.insert("height".into(), json!(height));
    content.insert("inlineWidth".into(), json!(fitted.width));
    content.insert("inlineHeight".into(), json!(fitted.height));
    content.insert("scaled".into(), json!(fitted.scaled));
    content.insert("display".into(), display_value);
    if let Some(count) = display_count {
        content.insert("displayCount".into(), count);
    }
    content.insert("scratchPath".into(), json!(scratch_display));
    if let Some(extra) = object.get("metadata").and_then(Value::as_object) {
        // Only non-sensitive metadata keys may pass through.
        for key in ["captureMs"] {
            if let Some(value) = extra.get(key) {
                content.insert(key.into(), value.clone());
            }
        }
    }
    ComputerOutcome {
        ok: true,
        error_code: None,
        content: Value::Object(content),
        duration_ms,
    }
}

/// Execute a validated Computer request through the injected executor and
/// shape the final tool content. Screenshot bytes are saved to scratch and
/// scaled before inline delivery when they exceed the shared byte budget.
pub async fn execute_computer_request(
    executor: &dyn ComputerExecutor,
    request: &ComputerRequest,
    scratch_root: Option<&Path>,
) -> ComputerOutcome {
    let started = Instant::now();
    match executor.execute(request).await {
        Err(error) => {
            let duration_ms = started.elapsed().as_millis() as u64;
            let code = if error.code.is_empty() {
                "TOOL_FAILED".to_string()
            } else {
                error.code
            };
            let message = if error.message.is_empty() {
                "computer action failed".to_string()
            } else {
                error.message
            };
            let content = error_content_from_executor(
                request,
                ComputerExecutorError {
                    code: code.clone(),
                    message,
                },
                duration_ms,
            );
            ComputerOutcome {
                ok: false,
                error_code: Some(code),
                content,
                duration_ms,
            }
        }
        Ok(result) => match request {
            ComputerRequest::Screenshot { .. } => {
                finish_screenshot(request, result, scratch_root, started)
            }
            _ => {
                let duration_ms = started.elapsed().as_millis() as u64;
                let text = format!(
                    "Computer action={}{} result=ok durationMs={}",
                    request.action(),
                    request.audit_fragment(),
                    duration_ms
                );
                let mut content = match result {
                    Value::Object(object) => object,
                    Value::Null => Map::new(),
                    other => {
                        let mut object = Map::new();
                        object.insert("result".into(), other);
                        object
                    }
                };
                content.insert("text".into(), json!(text));
                ComputerOutcome {
                    ok: true,
                    error_code: None,
                    content: Value::Object(content),
                    duration_ms,
                }
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeExecutor {
        result: Result<Value, ComputerExecutorError>,
        seen: Mutex<Vec<ComputerRequest>>,
    }

    impl FakeExecutor {
        fn new(result: Result<Value, ComputerExecutorError>) -> Self {
            Self {
                result,
                seen: Mutex::new(Vec::new()),
            }
        }
    }

    impl ComputerExecutor for FakeExecutor {
        fn execute<'a>(&'a self, request: &'a ComputerRequest) -> ComputerExecutorFuture<'a> {
            Box::pin(async move {
                self.seen.lock().unwrap().push(request.clone());
                self.result.clone()
            })
        }
    }

    #[test]
    fn parses_every_action_and_normalizes_defaults() {
        assert_eq!(
            parse_computer_args(&json!({"action":"screenshot"})).unwrap(),
            ComputerRequest::Screenshot {
                display: ComputerDisplay::All,
                region: None
            }
        );
        assert_eq!(
            parse_computer_args(&json!({
                "action":"screenshot",
                "display":1,
                "region":{"x":10,"y":20,"w":300,"h":200}
            }))
            .unwrap(),
            ComputerRequest::Screenshot {
                display: ComputerDisplay::Number(1),
                region: Some(Region {
                    x: 10,
                    y: 20,
                    w: 300,
                    h: 200
                })
            }
        );
        assert_eq!(
            parse_computer_args(&json!({"action":"click","x":5,"y":6})).unwrap(),
            ComputerRequest::Click {
                x: Some(5),
                y: Some(6),
                button: MouseButton::Left,
                count: 1
            }
        );
        assert_eq!(
            parse_computer_args(&json!({"action":"click","button":"right","count":2})).unwrap(),
            ComputerRequest::Click {
                x: None,
                y: None,
                button: MouseButton::Right,
                count: 2
            }
        );
        assert_eq!(
            parse_computer_args(&json!({"action":"scroll","deltaY":3})).unwrap(),
            ComputerRequest::Scroll {
                x: None,
                y: None,
                delta_y: 3
            }
        );
        assert_eq!(
            parse_computer_args(&json!({"action":"wait","ms":10000})).unwrap(),
            ComputerRequest::Wait { ms: 10_000 }
        );
    }

    #[test]
    fn rejects_invalid_schema_shapes() {
        let cases = [
            json!(null),
            json!({"action":"unknown"}),
            json!({"action":"click","x":1}),
            json!({"action":"click","count":0}),
            json!({"action":"click","count":4}),
            json!({"action":"click","button":"back"}),
            json!({"action":"click","extra":true}),
            json!({"action":"screenshot","display":-1}),
            json!({"action":"screenshot","display":"primary"}),
            json!({"action":"screenshot","region":{"x":0,"y":0,"w":0,"h":10}}),
            json!({"action":"screenshot","region":{"x":0,"y":0,"w":10}}),
            json!({"action":"move","x":1.5,"y":2}),
            json!({"action":"drag","fromX":0,"fromY":0,"toX":1,"toY":1,"extra":1}),
            json!({"action":"scroll","x":1,"deltaY":2}),
            json!({"action":"type","text":""}),
            json!({"action":"type","text":"x".repeat(MAX_TYPE_CHARS + 1)}),
            json!({"action":"wait","ms":MAX_WAIT_MS + 1}),
            json!({"action":"list_windows","extra":1}),
            json!({"action":"key","combo":"ctrl+unknown"}),
            json!({"action":"key","combo":"ctrl+shift"}),
        ];
        for args in cases {
            assert!(
                parse_computer_args(&args).is_err(),
                "expected invalid: {args}"
            );
        }
        let max_text = "x".repeat(MAX_TYPE_CHARS);
        assert!(parse_computer_args(&json!({"action":"type","text":max_text})).is_ok());
    }

    #[test]
    fn parses_whitelisted_key_combos() {
        assert_eq!(
            parse_key_combo("ctrl+shift+s").unwrap(),
            vec!["ctrl", "shift", "s"]
        );
        assert_eq!(parse_key_combo("Enter").unwrap(), vec!["enter"]);
        assert_eq!(parse_key_combo("alt+Tab").unwrap(), vec!["alt", "tab"]);
        assert_eq!(parse_key_combo("win+r").unwrap(), vec!["win", "r"]);
        assert_eq!(parse_key_combo("F12").unwrap(), vec!["f12"]);
        for bad in [
            "",
            "+",
            "ctrl",
            "ctrl+ctrl+a",
            "a+b",
            "ctrl+notakey",
            "ctrl+F25",
            "ctrl+F01",
            "ctrl+ä",
        ] {
            assert!(parse_key_combo(bad).is_err(), "expected invalid: {bad}");
        }
    }

    #[test]
    fn audit_text_masks_typed_text_and_never_echoes_it() {
        let secret = "alice@example.com";
        let args = json!({"action":"type","text":secret});
        let request = parse_computer_args(&args).unwrap();
        let fragment = request.audit_fragment();
        assert!(fragment.contains(&format!("textLength={}", secret.chars().count())));
        assert!(fragment.contains("ali…com"));
        assert!(!fragment.contains(secret));
        let text = audit_text_for_args(&args, true, 12, None);
        assert!(text.contains("action=type"));
        assert!(text.contains("textLength=17"));
        assert!(text.contains("result=ok"));
        assert!(text.contains("durationMs=12"));
        assert!(!text.contains(secret));
        assert_eq!(mask_text("short"), "***");

        let fields = audit_fields(&args, true, 12, None);
        assert_eq!(fields["textLength"], 17);
        assert_eq!(fields["textMask"], "ali…com");
        assert!(!fields.to_string().contains(secret));

        let preview = permission_preview(&args);
        assert_eq!(preview["action"], "type");
        assert_eq!(preview["textLength"], 17);
        assert!(!preview.to_string().contains(secret));
    }

    #[tokio::test]
    async fn fake_executor_receives_exact_normalized_request() {
        let fake = FakeExecutor::new(Ok(json!({"ok": true})));
        let args = json!({"action":"click","x":12,"y":34,"button":"right","count":2});
        let request = parse_computer_args(&args).unwrap();
        let outcome = execute_computer_request(&fake, &request, None).await;
        assert!(outcome.ok);
        assert_eq!(
            *fake.seen.lock().unwrap(),
            vec![ComputerRequest::Click {
                x: Some(12),
                y: Some(34),
                button: MouseButton::Right,
                count: 2
            }]
        );
        let text = outcome.content["text"].as_str().unwrap();
        assert!(text.contains("action=click"));
        assert!(text.contains("x=12 y=34"));
        assert!(text.contains("button=right count=2"));
        assert!(text.contains("result=ok"));
        assert!(text.contains("durationMs="));
    }

    #[tokio::test]
    async fn screenshot_returns_png_image_block_and_writes_scratch_copy() {
        let rgb: Vec<u8> = (0..4 * 3 * 3).map(|index| (index * 7) as u8).collect();
        let png = png::encode_rgb_png(4, 3, &rgb).unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
        let fake = FakeExecutor::new(Ok(json!({
            "pngBase64": encoded,
            "displayCount": 2
        })));
        let scratch = tempfile::tempdir().unwrap();
        let request = parse_computer_args(&json!({"action":"screenshot","display":"all"})).unwrap();
        let outcome = execute_computer_request(&fake, &request, Some(scratch.path())).await;
        assert!(outcome.ok, "{:?}", outcome.content);
        let images = outcome.content["images"].as_array().unwrap();
        assert_eq!(images.len(), 1);
        assert_eq!(images[0]["mimeType"], "image/png");
        assert!(images[0]["data"].as_str().unwrap().len() > 0);
        assert_eq!(outcome.content["width"], 4);
        assert_eq!(outcome.content["height"], 3);
        assert_eq!(outcome.content["display"], "all");
        assert_eq!(outcome.content["displayCount"], 2);
        assert_eq!(outcome.content["scaled"], false);
        let scratch_path = outcome.content["scratchPath"].as_str().unwrap();
        assert_eq!(std::fs::read(scratch_path).unwrap(), png);
        let text = outcome.content["text"].as_str().unwrap();
        assert!(text.contains("size=4x3"));
        assert!(text.contains("display=all"));
        assert!(text.contains("scratch="));
        assert!(text.contains("result=ok"));
        assert!(text.contains("durationMs="));
    }

    #[tokio::test]
    async fn screenshot_scales_oversize_inline_image_instead_of_failing() {
        let width = 1300u32;
        let height = 4u32;
        let mut state = 0x9E37_79B9u32;
        let mut rgb = Vec::with_capacity((width * height * 3) as usize);
        for _ in 0..(width * height) {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            rgb.push((state >> 24) as u8);
            rgb.push((state >> 16) as u8);
            rgb.push((state >> 8) as u8);
        }
        let png = png::encode_rgb_png(width, height, &rgb).unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
        let fake = FakeExecutor::new(Ok(json!({"pngBase64": encoded})));
        let scratch = tempfile::tempdir().unwrap();
        let request = parse_computer_args(&json!({"action":"screenshot"})).unwrap();
        let outcome = execute_computer_request(&fake, &request, Some(scratch.path())).await;
        assert!(outcome.ok, "{:?}", outcome.content);
        assert_eq!(outcome.content["scaled"], true);
        assert_eq!(outcome.content["width"], 1300);
        assert_eq!(outcome.content["inlineWidth"], 1280);
        assert!(outcome.content["inlineWidth"].as_u64().unwrap() <= MAX_INLINE_IMAGE_WIDTH as u64);
        let images = outcome.content["images"].as_array().unwrap();
        let inline = base64::engine::general_purpose::STANDARD
            .decode(images[0]["data"].as_str().unwrap())
            .unwrap();
        let (inline_width, _) = png::read_png_dimensions(&inline).unwrap();
        assert_eq!(inline_width, 1280);
        assert!(outcome.content["text"]
            .as_str()
            .unwrap()
            .contains("scaled=true"));
    }

    #[tokio::test]
    async fn executor_failure_is_reported_and_auditable() {
        let fake = FakeExecutor::new(Err(ComputerExecutorError {
            code: "SCREEN_LOCKED".into(),
            message: "screen is locked".into(),
        }));
        let request = parse_computer_args(&json!({"action":"move","x":1,"y":2})).unwrap();
        let outcome = execute_computer_request(&fake, &request, None).await;
        assert!(!outcome.ok);
        assert_eq!(outcome.error_code.as_deref(), Some("SCREEN_LOCKED"));
        let text = outcome.content["text"].as_str().unwrap();
        assert!(text.contains("action=move x=1 y=2"));
        assert!(text.contains("result=failed code=SCREEN_LOCKED"));
        assert!(text.contains("durationMs="));
    }

    #[test]
    fn plan_safe_actions_are_limited_to_inspection_and_wait() {
        for action in PLAN_SAFE_ACTIONS {
            assert!(KNOWN_ACTIONS.contains(action));
        }
        assert!(parse_computer_args(&json!({"action":"screenshot"}))
            .unwrap()
            .is_plan_safe());
        assert!(parse_computer_args(&json!({"action":"list_windows"}))
            .unwrap()
            .is_plan_safe());
        assert!(parse_computer_args(&json!({"action":"wait","ms":1}))
            .unwrap()
            .is_plan_safe());
        assert!(!parse_computer_args(&json!({"action":"move","x":1,"y":1}))
            .unwrap()
            .is_plan_safe());
        assert!(!parse_computer_args(&json!({"action":"type","text":"a"}))
            .unwrap()
            .is_plan_safe());
        assert!(
            !parse_computer_args(&json!({"action":"key","combo":"enter"}))
                .unwrap()
                .is_plan_safe()
        );
        assert!(!is_record(&Value::Null));
    }
}
