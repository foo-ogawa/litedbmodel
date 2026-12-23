//! The failures of a statement, and what a database's error code means.

use std::error::Error;
use std::sync::Arc;

/// The error a failure came from.
pub type Cause = Arc<dyn Error + Send + Sync>;

/// A statement failed: in the driver, or before it reached one.
#[derive(Debug, Clone)]
pub struct SqlFailure {
    /// `constraint_violation`, `foreign_key_violation`, `retryable`, `driver_error`,
    /// `write_outside_transaction`, `write_in_read_only_context`, `transaction_closed`, `transaction_rolled_back`,
    /// `middleware_error`.
    pub kind: String,
    /// The constraint a write violated; `None` when the failure is not one, or names none.
    pub constraint: Option<ConstraintKind>,
    /// What a caller may do: `fail` or `retry`.
    pub policy: String,
    /// The `SQLITE_*` name of a SQLite error.
    pub sqlite_code: Option<String>,
    pub message: String,
    /// The driver's own error, also reachable through [`Error::source`].
    pub cause: Option<Cause>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConstraintKind {
    /// A primary key too.
    Unique,
    ForeignKey,
    NotNull,
    Check,
}

impl SqlFailure {
    /// A `driver_error` without a cause: what a middleware or a [`crate::Driver`] of your own fails with.
    pub fn new(message: impl Into<String>) -> SqlFailure {
        SqlFailure {
            kind: "driver_error".into(),
            constraint: None,
            policy: "fail".into(),
            sqlite_code: None,
            message: message.into(),
            cause: None,
        }
    }

    /// The failure of a driver's error. `what` says what was being done; empty for SQLite, whose errors say it.
    pub fn from_driver(what: &str, error: impl Error + Send + Sync + 'static) -> SqlFailure {
        let code = driver_code(&error);
        let (kind, constraint) = code
            .as_ref()
            .and_then(classify)
            .unwrap_or(("driver_error", None));
        let text = driver_text(&error);
        let sqlite_code = match code {
            Some(DriverCode::Sqlite(code)) => Some(sqlite_name(code)),
            _ => None,
        };
        SqlFailure {
            kind: kind.into(),
            constraint,
            policy: if kind == "retryable" { "retry" } else { "fail" }.into(),
            message: match &sqlite_code {
                Some(name) => format!("[{name}] {text}"),
                None if what.is_empty() => text,
                None => format!("{what}: {text}"),
            },
            sqlite_code,
            cause: Some(Arc::new(error)),
        }
    }
}

impl std::fmt::Display for SqlFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl Error for SqlFailure {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.cause.as_deref().map(|e| e as &(dyn Error + 'static))
    }
}

/// The SQL failure in `error`'s chain: what kind it is, which constraint it violated, and — through its `cause` — the
/// driver's own error. `None` when there is none.
///
/// ```text
/// match create(email).await {
///     Err(e) if sql_failure_of(&e).is_some_and(|f| f.constraint == Some(ConstraintKind::Unique)) => Err(EmailTaken),
///     other => other.map_err(Into::into),
/// }
/// ```
// @implements FR-402
pub fn sql_failure_of<'a>(error: &'a (dyn Error + 'static)) -> Option<&'a SqlFailure> {
    chain(error).find_map(|e| e.downcast_ref())
}

pub(crate) fn chain<'a>(
    error: &'a (dyn Error + 'static),
) -> impl Iterator<Item = &'a (dyn Error + 'static)> {
    std::iter::successors(Some(error), |e| <dyn Error + 'static>::source(*e))
}
/// The part of `error`'s chain that comes from the database. What is around it is the application's own, and so is an error
/// without such a part, even when its text or its cause looks like that of a broken connection.
pub(crate) fn database_part<'a>(
    error: &'a (dyn Error + 'static),
) -> impl Iterator<Item = &'a (dyn Error + 'static)> {
    chain(error).skip_while(|e| {
        #[cfg(feature = "livedb")]
        if e.is::<tokio_postgres::Error>() || e.is::<sqlx::Error>() {
            return false;
        }
        !(e.is::<SqlFailure>() || e.is::<rusqlite::Error>())
    })
}
/// The driver's text. tokio-postgres says only "db error"; the server's message is behind it. Its DETAIL holds the values of the
/// row, and stays in the `cause`.
fn driver_text(error: &(dyn Error + 'static)) -> String {
    #[cfg(feature = "livedb")]
    if let Some(db) = error
        .downcast_ref::<tokio_postgres::Error>()
        .and_then(tokio_postgres::Error::as_db_error)
    {
        return format!(
            "{}: {} (SQLSTATE {})",
            db.severity(),
            db.message(),
            db.code().code()
        );
    }
    error.to_string()
}

/// The stable code of a database's error. A failure is told apart by it alone: its text may hold any value a statement
/// was given.
#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(not(feature = "livedb"), allow(dead_code))]
pub(crate) enum DriverCode {
    Postgres(String),
    Mysql(u16),
    /// The extended result code.
    Sqlite(i32),
}

pub(crate) fn driver_code(error: &(dyn Error + 'static)) -> Option<DriverCode> {
    chain(error).find_map(|e| {
        #[cfg(feature = "livedb")]
        {
            if let Some(state) = e
                .downcast_ref::<tokio_postgres::Error>()
                .and_then(tokio_postgres::Error::code)
            {
                return Some(DriverCode::Postgres(state.code().to_string()));
            }
            if let Some(sqlx::Error::Database(e)) = e.downcast_ref::<sqlx::Error>() {
                return e
                    .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
                    .map(|e| DriverCode::Mysql(e.number()));
            }
        }
        match e.downcast_ref::<rusqlite::Error>()? {
            rusqlite::Error::SqliteFailure(e, _) => Some(DriverCode::Sqlite(e.extended_code)),
            _ => None,
        }
    })
}

/// What a code means; the same table in every language of this library. A code that is not here is a `driver_error`.
// @implements FR-401
fn classify(code: &DriverCode) -> Option<(&'static str, Option<ConstraintKind>)> {
    use ConstraintKind::*;
    const CONSTRAINT: &str = "constraint_violation";
    Some(match code {
        DriverCode::Postgres(state) => match state.as_str() {
            "23505" => (CONSTRAINT, Some(Unique)),
            "23503" | "23001" => ("foreign_key_violation", Some(ForeignKey)),
            "23502" => (CONSTRAINT, Some(NotNull)),
            "23514" => (CONSTRAINT, Some(Check)),
            "23P01" | "23000" => (CONSTRAINT, None),
            "40001" | "40P01" => ("retryable", None),
            _ => return None,
        },
        DriverCode::Mysql(number) => match number {
            1062 | 1022 | 1169 | 1586 => (CONSTRAINT, Some(Unique)),
            1451 | 1452 | 1216 | 1217 => ("foreign_key_violation", Some(ForeignKey)),
            1048 | 1364 => (CONSTRAINT, Some(NotNull)),
            3819 | 4025 => (CONSTRAINT, Some(Check)),
            1213 | 1205 => ("retryable", None),
            _ => return None,
        },
        DriverCode::Sqlite(extended) => match (extended, extended & 0xFF) {
            (2067 | 1555, _) => (CONSTRAINT, Some(Unique)),
            (787, _) => ("foreign_key_violation", Some(ForeignKey)),
            (1299, _) => (CONSTRAINT, Some(NotNull)),
            (275, _) => (CONSTRAINT, Some(Check)),
            (_, 19) => (CONSTRAINT, None),
            (_, 5 | 6) => ("retryable", None),
            _ => return None,
        },
    })
}
fn sqlite_name(extended: i32) -> String {
    match (extended, extended & 0xFF) {
        (787, _) => "SQLITE_CONSTRAINT_FOREIGNKEY".into(),
        (_, 19) => "SQLITE_CONSTRAINT".into(),
        (_, 5) => "SQLITE_BUSY".into(),
        (_, 6) => "SQLITE_LOCKED".into(),
        _ => format!("SQLITE_{extended}"),
    }
}

/// The context a [`LimitExceededError`] was raised from (Rust port of the TS `LimitExceededContext`,
/// spec §E-2). `"find"` — a top-level read exceeded the find hard limit (the reported `count` is the
/// `LIMIT hardLimit + 1` N+1 fetch size — the TRUE total is only known to be MORE than the cap).
/// `"relation"` — a hasMany relation batch exceeded the hasMany hard limit (the batch is fetched in
/// full, so the reported `count` is the EXACT batch total).
pub const LIMIT_CONTEXT_FIND: &str = "find";
/// See [`LIMIT_CONTEXT_FIND`].
pub const LIMIT_CONTEXT_RELATION: &str = "relation";

/// The SHARED cross-language runaway-prevention contract (Phase E-2, epic #74; Rust port of the TS
/// reference `LimitExceededError` in `src/scp/errors.ts`, #99). Raised by the runtime post-fetch
/// guard when a read / relation batch returns MORE rows than the baked hard limit, so an accidental
/// missing-WHERE / N+1 pattern fails LOUD instead of loading an unbounded result set.
///
/// Byte-for-byte mirror of the reference error shape:
///   - fields: `limit` (the cap), `count` (rows fetched — see [`LIMIT_CONTEXT_FIND`]),
///     `context` (`"find"` | `"relation"`), `model` (the read/parent model — the relation's TARGET
///     TABLE in the relation context), `relation` (the relation NAME, `"relation"` context only);
///   - message: `Query limit exceeded: <where> returned <count-phrase> records, but limit is
///     <limit>. This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher
///     limit or use pagination.` — `find` reports `more than <limit>` (N+1 fetch), `relation`
///     reports the exact `<count>`.
///
/// NOT a [`SqlFailure`]: a runaway guard is a litedbmodel-level policy error, not a mapped driver
/// failure, and it carries no `SQLITE_*` code — so it propagates as its OWN error (the read path's
/// `re_error_to_sql_failure` never re-wraps it).
#[derive(Debug, Clone)]
pub struct LimitExceededError {
    /// The row cap.
    pub limit: i64,
    /// Rows fetched. `find`: the `LIMIT hardLimit + 1` fetch size. `relation`: the EXACT batch total.
    pub count: i64,
    /// `"find"` or `"relation"` ([`LIMIT_CONTEXT_FIND`] / [`LIMIT_CONTEXT_RELATION`]).
    pub context: String,
    /// The read/parent model (find) or the relation's TARGET TABLE (relation).
    pub model: Option<String>,
    /// The relation NAME — present only in the `"relation"` context.
    pub relation: Option<String>,
    /// The rendered message (built once at construction — byte-identical to the TS reference).
    pub message: String,
}

impl LimitExceededError {
    /// Build a [`LimitExceededError`], rendering the SHARED message byte-for-byte with the TS
    /// reference (`errors.ts` `LimitExceededError` constructor).
    pub fn new(
        limit: i64,
        count: i64,
        context: &str,
        model: Option<String>,
        relation: Option<String>,
    ) -> Self {
        let unknown = "unknown".to_string();
        let where_ = if context == LIMIT_CONTEXT_FIND {
            format!("find() on {}", model.as_ref().unwrap_or(&unknown))
        } else {
            format!(
                "relation '{}' on {}",
                relation.as_ref().unwrap_or(&unknown),
                model.as_ref().unwrap_or(&unknown)
            )
        };
        let count_phrase = if context == LIMIT_CONTEXT_FIND {
            format!("more than {limit}")
        } else {
            count.to_string()
        };
        let message = format!(
            "Query limit exceeded: {where_} returned {count_phrase} records, but limit is {limit}. \
             This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher \
             limit or use pagination."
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

    /// The SHARED post-fetch runaway check (SSoT) — the ONE `count > limit ⇒ throw` primitive both
    /// the FIND-context guard and the native-codegen read guard [`check_find_hard_limit`], plus the RELATION-context guard
    /// ([`crate::relation`] `run_relation_op`) call — so no path re-implements the comparison or the
    /// error assembly. The caller supplies the resolved `limit` (the cap baked onto the compiled
    /// artifact at generation time), the fetched `count`, and the context/model/relation identity; the
    /// byte-identical message is rendered by [`LimitExceededError::new`]. `Ok(())` when within the cap.
    pub fn check(
        limit: i64,
        count: i64,
        context: &str,
        model: Option<String>,
        relation: Option<String>,
    ) -> Result<(), LimitExceededError> {
        if count > limit {
            Err(LimitExceededError::new(
                limit, count, context, model, relation,
            ))
        } else {
            Ok(())
        }
    }
}

/// The FIND-context runaway guard shared by BOTH execution paths (SSoT): the mode-2 read-graph guard
/// The native-codegen guarded entry bakes the
/// SAME cap from that `findGuard` meta and passes the de-boxed row count). Both call THIS — the compile
/// injects `LIMIT hardLimit + 1`, so a `count` of `hardLimit + 1` means the TRUE total exceeds the cap
/// and the read fails LOUD (`context: find`) instead of loading an unbounded set. A thin find-context
/// adapter over [`LimitExceededError::check`]; the relation guard calls that core directly with its own
/// context. `Ok(())` when within the cap.
pub fn check_find_hard_limit(
    limit: i64,
    count: i64,
    model: Option<&str>,
) -> Result<(), LimitExceededError> {
    LimitExceededError::check(
        limit,
        count,
        LIMIT_CONTEXT_FIND,
        model.map(str::to_string),
        None,
    )
}

impl std::fmt::Display for LimitExceededError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl Error for LimitExceededError {}

/// A statement returned another number of rows than the declared one.
#[derive(Debug, Clone)]
// @implements FR-404
pub struct RowCountError(pub(crate) &'static str);
impl std::fmt::Display for RowCountError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl Error for RowCountError {}

#[cfg(test)]
mod tests {
    use super::*;

    fn sqlite(sql: &str) -> SqlFailure {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys = ON; CREATE TABLE p (id INTEGER PRIMARY KEY, u TEXT UNIQUE, n TEXT NOT NULL CHECK (n <> 'bad')); CREATE TABLE c (p INTEGER REFERENCES p (id)); INSERT INTO p VALUES (1, 'a', 'x')").unwrap();
        SqlFailure::from_driver("", c.execute(sql, []).unwrap_err())
    }

    #[test]
    fn a_constraint_is_told_apart_by_its_code() {
        use ConstraintKind::*;
        for (sql, kind, constraint) in [
            (
                "INSERT INTO p VALUES (2, 'a', 'x')",
                "constraint_violation",
                Some(Unique),
            ),
            (
                "INSERT INTO p VALUES (1, 'b', 'x')",
                "constraint_violation",
                Some(Unique),
            ),
            (
                "INSERT INTO p VALUES (2, 'b', NULL)",
                "constraint_violation",
                Some(NotNull),
            ),
            (
                "INSERT INTO p VALUES (2, 'b', 'bad')",
                "constraint_violation",
                Some(Check),
            ),
            (
                "INSERT INTO c VALUES (9)",
                "foreign_key_violation",
                Some(ForeignKey),
            ),
            ("INSERT INTO nowhere VALUES (1)", "driver_error", None),
        ] {
            let e = sqlite(sql);
            assert_eq!((e.kind.as_str(), e.constraint), (kind, constraint), "{sql}");
        }
    }

    #[test]
    fn the_failure_and_the_driver_error_are_found_behind_a_generated_one() {
        let mut generated = crate::BehaviorError::new("OP_FAILED", "operation 'n0' failed");
        generated.cause = Some(Arc::new(crate::rt::Failure::Sql(sqlite(
            "INSERT INTO p VALUES (2, 'a', 'x')",
        ))));
        let found = sql_failure_of(&generated).unwrap();
        assert_eq!(found.constraint, Some(ConstraintKind::Unique));
        assert!(found.cause.as_ref().unwrap().is::<rusqlite::Error>());
        assert!(sql_failure_of(&crate::BehaviorError::new("TYPE_MISMATCH", "no SQL")).is_none());
    }
}
