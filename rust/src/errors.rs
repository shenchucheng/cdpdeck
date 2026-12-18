use serde::Serialize;
use std::fmt;

#[allow(non_camel_case_types)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    INVALID_PARAMS,
    UNAUTHORIZED,
    PORT_CONFLICT,
    PROTOCOL_MISMATCH,
    EXTENSION_DISCONNECTED,
    PEER_NOT_READY,
    PAUSED,
    TAB_NOT_OWNED,
    NO_SESSION_TAB,
    TAB_GONE,
    URL_BLOCKED,
    ORIGIN_MISMATCH,
    EVALUATE_DISABLED,
    FILE_UPLOAD_DISABLED,
    DEBUGGER_BUSY,
    ELEMENT_NOT_FOUND,
    STALE_REF,
    OCCLUDED,
    LOAD_TIMEOUT,
    TIMEOUT,
    CANCELLED,
    SCREENSHOT_UNAVAILABLE,
    ALREADY_RECORDING,
    NOT_RECORDING,
    TOO_MANY_REQUESTS,
    INTERNAL,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::INVALID_PARAMS => "INVALID_PARAMS",
            ErrorCode::UNAUTHORIZED => "UNAUTHORIZED",
            ErrorCode::PORT_CONFLICT => "PORT_CONFLICT",
            ErrorCode::PROTOCOL_MISMATCH => "PROTOCOL_MISMATCH",
            ErrorCode::EXTENSION_DISCONNECTED => "EXTENSION_DISCONNECTED",
            ErrorCode::PEER_NOT_READY => "PEER_NOT_READY",
            ErrorCode::PAUSED => "PAUSED",
            ErrorCode::TAB_NOT_OWNED => "TAB_NOT_OWNED",
            ErrorCode::NO_SESSION_TAB => "NO_SESSION_TAB",
            ErrorCode::TAB_GONE => "TAB_GONE",
            ErrorCode::URL_BLOCKED => "URL_BLOCKED",
            ErrorCode::ORIGIN_MISMATCH => "ORIGIN_MISMATCH",
            ErrorCode::EVALUATE_DISABLED => "EVALUATE_DISABLED",
            ErrorCode::FILE_UPLOAD_DISABLED => "FILE_UPLOAD_DISABLED",
            ErrorCode::DEBUGGER_BUSY => "DEBUGGER_BUSY",
            ErrorCode::ELEMENT_NOT_FOUND => "ELEMENT_NOT_FOUND",
            ErrorCode::STALE_REF => "STALE_REF",
            ErrorCode::OCCLUDED => "OCCLUDED",
            ErrorCode::LOAD_TIMEOUT => "LOAD_TIMEOUT",
            ErrorCode::TIMEOUT => "TIMEOUT",
            ErrorCode::CANCELLED => "CANCELLED",
            ErrorCode::SCREENSHOT_UNAVAILABLE => "SCREENSHOT_UNAVAILABLE",
            ErrorCode::ALREADY_RECORDING => "ALREADY_RECORDING",
            ErrorCode::NOT_RECORDING => "NOT_RECORDING",
            ErrorCode::TOO_MANY_REQUESTS => "TOO_MANY_REQUESTS",
            ErrorCode::INTERNAL => "INTERNAL",
        }
    }

    pub fn from_str_code(s: &str) -> Self {
        match s {
            "INVALID_PARAMS" => ErrorCode::INVALID_PARAMS,
            "UNAUTHORIZED" => ErrorCode::UNAUTHORIZED,
            "PORT_CONFLICT" => ErrorCode::PORT_CONFLICT,
            "PROTOCOL_MISMATCH" => ErrorCode::PROTOCOL_MISMATCH,
            "EXTENSION_DISCONNECTED" => ErrorCode::EXTENSION_DISCONNECTED,
            "PEER_NOT_READY" => ErrorCode::PEER_NOT_READY,
            "PAUSED" => ErrorCode::PAUSED,
            "TAB_NOT_OWNED" => ErrorCode::TAB_NOT_OWNED,
            "NO_SESSION_TAB" => ErrorCode::NO_SESSION_TAB,
            "TAB_GONE" => ErrorCode::TAB_GONE,
            "URL_BLOCKED" => ErrorCode::URL_BLOCKED,
            "ORIGIN_MISMATCH" => ErrorCode::ORIGIN_MISMATCH,
            "EVALUATE_DISABLED" => ErrorCode::EVALUATE_DISABLED,
            "FILE_UPLOAD_DISABLED" => ErrorCode::FILE_UPLOAD_DISABLED,
            "DEBUGGER_BUSY" => ErrorCode::DEBUGGER_BUSY,
            "ELEMENT_NOT_FOUND" => ErrorCode::ELEMENT_NOT_FOUND,
            "STALE_REF" => ErrorCode::STALE_REF,
            "OCCLUDED" => ErrorCode::OCCLUDED,
            "LOAD_TIMEOUT" => ErrorCode::LOAD_TIMEOUT,
            "TIMEOUT" => ErrorCode::TIMEOUT,
            "CANCELLED" => ErrorCode::CANCELLED,
            "SCREENSHOT_UNAVAILABLE" => ErrorCode::SCREENSHOT_UNAVAILABLE,
            "ALREADY_RECORDING" => ErrorCode::ALREADY_RECORDING,
            "NOT_RECORDING" => ErrorCode::NOT_RECORDING,
            "TOO_MANY_REQUESTS" => ErrorCode::TOO_MANY_REQUESTS,
            _ => ErrorCode::INTERNAL,
        }
    }

    pub fn is_retryable(self) -> bool {
        matches!(
            self,
            ErrorCode::EXTENSION_DISCONNECTED
                | ErrorCode::PEER_NOT_READY
                | ErrorCode::LOAD_TIMEOUT
                | ErrorCode::TIMEOUT
                | ErrorCode::SCREENSHOT_UNAVAILABLE
                | ErrorCode::TOO_MANY_REQUESTS
                | ErrorCode::DEBUGGER_BUSY
        )
    }

    #[allow(dead_code)]
    pub fn cli_exit_code(self) -> i32 {
        match self {
            ErrorCode::INVALID_PARAMS | ErrorCode::URL_BLOCKED | ErrorCode::ORIGIN_MISMATCH => 2,
            c if c.is_retryable() => 3,
            _ => 1,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone)]
pub struct BridgeError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
}

impl BridgeError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        let msg = message.into();
        let final_msg = if msg.is_empty() {
            code.as_str().to_string()
        } else {
            msg
        };
        Self {
            code,
            message: final_msg,
            retryable: code.is_retryable(),
        }
    }

    pub fn with_retryable(code: ErrorCode, message: impl Into<String>, retryable: bool) -> Self {
        let mut e = Self::new(code, message);
        e.retryable = retryable;
        e
    }

    pub fn to_payload(&self) -> ErrorPayload {
        ErrorPayload {
            code: self.code.as_str().to_string(),
            message: self.message.clone(),
            retryable: self.retryable,
        }
    }

    pub fn cli_exit_code(&self) -> i32 {
        if matches!(
            self.code,
            ErrorCode::INVALID_PARAMS | ErrorCode::URL_BLOCKED | ErrorCode::ORIGIN_MISMATCH
        ) {
            2
        } else if self.retryable {
            3
        } else {
            1
        }
    }
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for BridgeError {}
