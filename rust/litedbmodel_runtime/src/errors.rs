//! litedbmodel v2 SCP — Error Mapping (Rust port of `src/scp/errors.ts`).
//!
//! Maps a SQLite driver error (`rusqlite::Error`) to a structured [`SqlFailure`] with a stable
//! `kind` + the bc Execution-Plan Policy Kind the runtime honors (fail / retry / continue),
//! mirroring the audited Python/PHP ports.
//!
//! The mapping is closed and explicit (no silent catch-all that hides a driver error): an
//! unrecognized error maps to `kind = "driver_error"` / `policy = "fail"` — loud, and carrying the
//! original `SQLITE_*` code + message. The `SQLITE_*` code family is mirrored from the TS
//! reference; the `rusqlite` extended result code is translated to the canonical `SQLITE_*` name so
//! the same kind/policy is produced as the better-sqlite3 / stdlib-sqlite3 seams.

use rusqlite::ffi::ErrorCode;

/// A mapped SCP failure: SCP `kind`, honored bc Policy Kind, the SQLite code, a message.
// @implements API-1, TX-14
#[derive(Debug, Clone)]
pub struct SqlFailure {
    pub kind: String,
    pub policy: String,
    pub sqlite_code: Option<String>,
    pub message: String,
    /// The live database driver's own error this failure maps (a `tokio_postgres::Error` /
    /// `sqlx::Error`), `None` for a failure the runtime raised itself. [`std::error::Error::source`]
    /// returns it, and [`SqlFailure::db_code`] reads the database's code from it.
    pub wrapped: Option<std::sync::Arc<dyn std::error::Error + Send + Sync + 'static>>,
}

// @implements TX-14
impl SqlFailure {
    /// The code the database gave the failure: the SQLSTATE on PostgreSQL (`"40P01"`), the error
    /// number on MySQL (`"1213"`). `None` when the driver's error carries none (a lost connection, a
    /// failure of the runtime itself). The kind of a failure ([`SqlFailure::of_driver`]), whether a
    /// transaction may run again and whether the connection is lost are all read from it.
    // @implements TX-14
    pub fn db_code(&self) -> Option<String> {
        if let Some(Coded(code)) = self.wrapped.as_deref().and_then(|e| e.downcast_ref()) {
            return Some(code.clone());
        }
        #[cfg(feature = "livedb")]
        {
            let wrapped = self.wrapped.as_deref()?;
            if let Some(e) = wrapped.downcast_ref::<tokio_postgres::Error>() {
                return e.as_db_error().map(|db| db.code().code().to_string());
            }
            if let Some(e) = wrapped.downcast_ref::<sqlx::Error>() {
                return e
                    .as_database_error()?
                    .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
                    .map(|my| my.number().to_string());
            }
        }
        None
    }

    /// The failure of a statement on a connection the application opened ([`UserConnection`](crate::UserConnection)), by the
    /// code the database gave it: the SQLSTATE on PostgreSQL (`"40P01"`), the error number on MySQL (`"1213"`), the name of
    /// the extended result code on SQLite (`"SQLITE_CONSTRAINT_UNIQUE"`). It has the kind that a failure of a connection of
    /// this crate has. `None`: the database gave none.
    // @implements TX-14, CONF-13
    pub fn of_code(code: Option<&str>, message: impl Into<String>) -> SqlFailure {
        let message = message.into();
        match code {
            Some(code) if code.starts_with("SQLITE_") => of_sqlite_code(code.into(), message),
            Some(code) => SqlFailure::kinded(message, std::sync::Arc::new(Coded(code.into()))),
            None => SqlFailure::driver(message),
        }
    }

    /// A failure without a code of the database.
    // @implements TX-14
    pub(crate) fn driver(message: impl Into<String>) -> SqlFailure {
        SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: message.into(),
        }
    }

    /// The failure of the live driver's `error`, with `message`: the kind its number ([`SqlFailure::db_code`],
    /// [`failure_of_db_code`]) says, `driver_error` otherwise. The driver's error is kept as [`SqlFailure::wrapped`].
    // @implements TX-14
    #[cfg(feature = "livedb")]
    pub(crate) fn of_driver(
        message: String,
        error: impl std::error::Error + Send + Sync + 'static,
    ) -> SqlFailure {
        SqlFailure::kinded(message, std::sync::Arc::new(error))
    }

    // @implements TX-14
    fn kinded(
        message: String,
        error: std::sync::Arc<dyn std::error::Error + Send + Sync + 'static>,
    ) -> SqlFailure {
        let mut failure = SqlFailure::driver(message);
        failure.wrapped = Some(error);
        match failure.db_code().as_deref().and_then(failure_of_db_code) {
            Some(kind @ ("constraint_violation" | "foreign_key_violation")) => {
                failure.kind = kind.into()
            }
            Some("retryable") => {
                failure.kind = "retryable".into();
                failure.policy = "retry".into();
            }
            _ => {}
        }
        failure
    }
}

/// The code of a failure the application's own client reported.
// @implements TX-14, CONF-13
#[derive(Debug)]
struct Coded(String);

// @implements TX-14, CONF-13
impl std::fmt::Display for Coded {
    // @implements TX-14, CONF-13
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "code {}", self.0)
    }
}
// @implements TX-14, CONF-13
impl std::error::Error for Coded {}

/// What the number of a PostgreSQL / MySQL failure ([`SqlFailure::db_code`]) says it is: a kind, `connection`,
/// or `None` for a number not in the table.
// @implements TX-14
pub(crate) fn failure_of_db_code(code: &str) -> Option<&'static str> {
    match code {
        // not_null / unique / check / exclusion violation; ER_BAD_NULL_ERROR / ER_DUP_ENTRY / ER_CHECK_CONSTRAINT_VIOLATED
        "23502" | "23505" | "23514" | "23P01" | "1048" | "1062" | "3819" => {
            Some("constraint_violation")
        }
        // foreign_key_violation; ER_NO_REFERENCED_ROW(_2) / ER_ROW_IS_REFERENCED(_2)
        "23503" | "1216" | "1217" | "1451" | "1452" => Some("foreign_key_violation"),
        // serialization_failure / deadlock_detected; ER_LOCK_WAIT_TIMEOUT / ER_LOCK_DEADLOCK
        "40001" | "40P01" | "1205" | "1213" => Some("retryable"),
        // admin_shutdown / ER_CLIENT_INTERACTION_TIMEOUT: the server ended the connection
        "57P01" | "4031" => Some("connection"),
        _ => None,
    }
}

// @implements API-1
impl std::fmt::Display for SqlFailure {
    // @implements API-1
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
// @implements API-1
impl std::error::Error for SqlFailure {
    // @implements API-1
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.wrapped
            .as_deref()
            .map(|e| e as &(dyn std::error::Error + 'static))
    }
}

/// A failure that is a [`SqlFailure`], or was caused by one: what [`crate::is_connection_error`] reads.
// @implements TX-8, TX-14, API-1
pub trait SqlError {
    // @implements TX-14
    fn sql_failure(&self) -> Option<&SqlFailure>;
}

// @implements TX-14
impl SqlError for SqlFailure {
    // @implements TX-14
    fn sql_failure(&self) -> Option<&SqlFailure> {
        Some(self)
    }
}

/// The failure of a generated function or of a transaction has the SQL failure among its causes.
// @implements TX-10, TX-14
impl SqlError for crate::wire::BehaviorError {
    // @implements TX-10, TX-14
    fn sql_failure(&self) -> Option<&SqlFailure> {
        let mut cause: Option<&(dyn std::error::Error + 'static)> = Some(self);
        while let Some(c) = cause {
            if let Some(sql) = c.downcast_ref::<SqlFailure>() {
                return Some(sql);
            }
            cause = c.source();
        }
        None
    }
}

// @implements TX-14
impl<E: SqlError + ?Sized> SqlError for Box<E> {
    // @implements TX-14
    fn sql_failure(&self) -> Option<&SqlFailure> {
        (**self).sql_failure()
    }
}

// @implements TX-14
impl<E: SqlError + ?Sized> SqlError for std::sync::Arc<E> {
    // @implements TX-14
    fn sql_failure(&self) -> Option<&SqlFailure> {
        (**self).sql_failure()
    }
}

/// [`LimitExceededError::context`] of a read over its `findHardLimit`.
// @implements LIMIT-1
pub const LIMIT_CONTEXT_FIND: &str = "find";
/// [`LimitExceededError::context`] of a relation read over its `hasManyHardLimit`.
// @implements LIMIT-1
pub const LIMIT_CONTEXT_RELATION: &str = "relation";

/// A read that returned more rows than its hard limit (the TS `LimitExceededError`): it fails instead of loading
/// an unbounded set, or handing back a cut-off one. The read stops at the limit + 1, so the total can be more than
/// `count`. It is the [`std::error::Error::source`] of the `LIMIT_EXCEEDED` failure of a generated function.
// @implements LIMIT-1, GEN-10, FR-031
#[derive(Debug, Clone)]
pub struct LimitExceededError {
    /// The hard limit.
    pub limit: i64,
    /// The rows the read fetched.
    pub count: i64,
    /// [`LIMIT_CONTEXT_FIND`] or [`LIMIT_CONTEXT_RELATION`].
    pub context: String,
    /// The class of the model that is read, or that declares the relation.
    pub model: Option<String>,
    /// The name of the relation; `None` for a `find`.
    pub relation: Option<String>,
    /// The text of the failure.
    pub message: String,
}

// @implements LIMIT-1, GEN-10, FR-031-01
impl LimitExceededError {
    /// The failure of a read of `count` rows under `limit`: of the relation `relation`, else of a `find`.
    // @implements LIMIT-1, GEN-10
    pub(crate) fn new(
        limit: i64,
        count: i64,
        model: Option<String>,
        relation: Option<String>,
    ) -> Self {
        let on = model.as_deref().unwrap_or("unknown");
        let (context, read) = match &relation {
            Some(name) => (
                LIMIT_CONTEXT_RELATION,
                format!("relation '{name}' on {on} returned {count}"),
            ),
            None => (
                LIMIT_CONTEXT_FIND,
                format!("find() on {on} returned more than {limit}"),
            ),
        };
        let message = format!(
            "Query limit exceeded: {read} records, but limit is {limit}. This usually indicates a missing WHERE \
             clause or an N+1 query pattern. Set a higher limit or use pagination."
        );
        LimitExceededError {
            limit,
            count,
            context: context.to_string(),
            model,
            relation,
            message,
        }
    }
}

// @implements LIMIT-1
impl std::fmt::Display for LimitExceededError {
    // @implements LIMIT-1
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
// @implements LIMIT-1
impl std::error::Error for LimitExceededError {}

/// Extended-result-code → canonical `SQLITE_*` name (subset the reference distinguishes).
// @implements TX-14
fn code_name_from_extended(primary: ErrorCode, extended: i32) -> Option<String> {
    // Extended constraint codes (primary = SQLITE_CONSTRAINT = 19).
    const SQLITE_CONSTRAINT_FOREIGNKEY: i32 = 787; // (19 | (3<<8))
    match extended {
        SQLITE_CONSTRAINT_FOREIGNKEY => return Some("SQLITE_CONSTRAINT_FOREIGNKEY".to_string()),
        5 | 261 => return Some("SQLITE_BUSY".to_string()),
        6 | 262 => return Some("SQLITE_LOCKED".to_string()),
        _ => {}
    }
    match primary {
        ErrorCode::ConstraintViolation => Some("SQLITE_CONSTRAINT".to_string()),
        ErrorCode::DatabaseBusy => Some("SQLITE_BUSY".to_string()),
        ErrorCode::DatabaseLocked => Some("SQLITE_LOCKED".to_string()),
        _ => None,
    }
}

/// Map a caught `rusqlite` error to a [`SqlFailure`] (byte-for-byte kind/policy with the TS/Py/PHP
/// references).
// @implements TX-14
pub fn map_sqlite_error(e: &rusqlite::Error) -> SqlFailure {
    let code: Option<String> = match e {
        rusqlite::Error::SqliteFailure(ffi_err, _) => {
            code_name_from_extended(ffi_err.code, ffi_err.extended_code)
        }
        _ => extract_code_from_message(&e.to_string()),
    };

    match code {
        Some(code) => {
            let tagged = format!("[{code}] {e}");
            of_sqlite_code(code, tagged)
        }
        None => SqlFailure::driver(e.to_string()),
    }
}

/// The failure of the SQLite code `code`.
// @implements TX-14
fn of_sqlite_code(code: String, tagged: String) -> SqlFailure {
    if code == "SQLITE_CONSTRAINT_FOREIGNKEY" {
        SqlFailure {
            wrapped: None,
            kind: "foreign_key_violation".into(),
            policy: "fail".into(),
            sqlite_code: Some(code),
            message: tagged,
        }
    } else if code.starts_with("SQLITE_CONSTRAINT") {
        SqlFailure {
            wrapped: None,
            kind: "constraint_violation".into(),
            policy: "fail".into(),
            sqlite_code: Some(code),
            message: tagged,
        }
    } else if code == "SQLITE_BUSY" || code == "SQLITE_LOCKED" {
        SqlFailure {
            wrapped: None,
            kind: "retryable".into(),
            policy: "retry".into(),
            sqlite_code: Some(code),
            message: tagged,
        }
    } else {
        SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: Some(code),
            message: tagged,
        }
    }
}

/// Recover a `SQLITE_*` code embedded in a bc `OP_FAILED` message (the runtime re-surfaces a
/// structured failure from a handler `{error}` that carries the tag), mirroring the Python/PHP
/// `re_error_to_sql_failure`.
// @implements TX-14
pub fn extract_code_from_message(message: &str) -> Option<String> {
    let start = message.find("SQLITE_")?;
    let rest = &message[start..];
    let end = rest
        .char_indices()
        .find(|(_, c)| !(c.is_ascii_uppercase() || *c == '_'))
        .map(|(i, _)| i)
        .unwrap_or(rest.len());
    Some(rest[..end].to_string())
}

// `BehaviorError` is generated (crate::wire); its constructors of the runtime live here.
// @implements TX-14
impl crate::wire::BehaviorError {
    /// The same failure carrying the leaf's structured Error Value.
    // @implements TX-14
    pub fn with_detail(
        code: impl Into<String>,
        message: impl Into<String>,
        detail: crate::wire::ErrorDetail,
    ) -> Self {
        crate::wire::BehaviorError {
            detail: Some(Box::new(detail)),
            ..Self::new(code, message)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The message of a failure of the driver that carries no SQLite code is the driver's.
    // @verifies TX-14
    #[test]
    fn a_failure_without_a_sqlite_code_has_the_drivers_message() {
        let e = rusqlite::Error::QueryReturnedNoRows;
        let failure = map_sqlite_error(&e);
        assert_eq!(
            (failure.kind.as_str(), failure.policy.as_str()),
            ("driver_error", "fail")
        );
        assert_eq!(failure.message, e.to_string());
    }

    /// The numbers of PostgreSQL and MySQL say the kind of a failure.
    // @verifies TX-14
    #[test]
    fn the_numbers_of_postgres_and_mysql_say_the_kind() {
        for (code, kind) in [
            ("23505", Some("constraint_violation")),
            ("1062", Some("constraint_violation")),
            ("23503", Some("foreign_key_violation")),
            ("1452", Some("foreign_key_violation")),
            ("40P01", Some("retryable")),
            ("1213", Some("retryable")),
            ("57P01", Some("connection")),
            ("4031", Some("connection")),
            ("42P01", None),
        ] {
            assert_eq!(failure_of_db_code(code), kind, "{code}");
        }
    }
}
