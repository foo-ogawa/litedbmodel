//! litedbmodel v2 SCP — the **tx-completeness contract** (Phase B / #82, rust port of
//! `src/scp/tx-options.ts`): the [`TransactionOptions`] shape + defaults, the [`IsolationLevel`]
//! enum + per-dialect isolation-level SQL, the retryable-error classifier, and the write=tx guard
//! errors ([`WriteOutsideTransactionError`] / [`WriteInReadOnlyContextError`]).
//!
//! This is the rust mirror of the Phase B **API REFERENCE** (`tx-options.ts`, #81): the option
//! field names + defaults, guard-error semantics, isolation-level→SQL mapping per dialect,
//! retryable-error classification, and retry-loop policy all match that contract exactly. It is
//! dialect-neutral and driver-agnostic on purpose: [`crate::exec_context::transaction`] consumes it;
//! nothing here touches a connection. It layers the options/guards/retry/isolation on top of the
//! Phase A [`crate::exec_context::ExecutionContext`] + owned-connection ownership
//! ([`crate::exec_context::with_transaction_decided`]); it does NOT re-implement connection
//! ownership. It mirrors v1 `litedbmodel.rs` `transaction_with_options` (`handler.rs:216`) + the v1
//! `TransactionOptions` (`types.rs:299`) + the write=tx guard (`model.rs:1045`) but on the SCP seam.

use crate::errors::{database_part, driver_code, DriverCode, SqlFailure};
use std::error::Error;

// ── Isolation level (the portable enum + per-dialect SQL) ─────────────────────

/// The three portable SQL isolation levels the tx API exposes (matching the v2 public surface).
/// READ UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ
/// COMMITTED) nor a correctness-minded default wants it, and omitting it keeps the ports' enum
/// identical. The value maps to the canonical SQL phrase via [`IsolationLevel::phrase`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IsolationLevel {
    /// `READ COMMITTED` — a statement sees rows committed before it began (no dirty reads).
    ReadCommitted,
    /// `REPEATABLE READ` — a re-read inside one tx sees the SAME snapshot (no non-repeatable reads).
    RepeatableRead,
    /// `SERIALIZABLE` — the strongest level; concurrent txs serialize (PG raises 40001 on write-skew).
    Serializable,
}

impl IsolationLevel {
    /// The canonical SQL phrase for this level (e.g. `SERIALIZABLE`). Mirrors `isolationPhrase`.
    pub fn phrase(self) -> &'static str {
        match self {
            IsolationLevel::ReadCommitted => "READ COMMITTED",
            IsolationLevel::RepeatableRead => "REPEATABLE READ",
            IsolationLevel::Serializable => "SERIALIZABLE",
        }
    }
}

/// The dialect a tx runs against (the isolation-SQL is per-dialect). Mirrors the makeSQL `Dialect`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Postgres,
    Mysql,
    Sqlite,
}

impl Dialect {
    /// Parse the dialect name the bundle carries (fail-closed on an unknown value).
    pub fn parse(name: &str) -> Result<Dialect, SqlFailure> {
        match name {
            "postgres" => Ok(Dialect::Postgres),
            "mysql" => Ok(Dialect::Mysql),
            "sqlite" => Ok(Dialect::Sqlite),
            other => Err(SqlFailure::new(format!(
                "scp tx: unknown dialect '{other}'"
            ))),
        }
    }
}

/// The tx-start statements for `dialect` at `isolation` (in issue order). Per-dialect because the
/// three engines express per-transaction isolation DIFFERENTLY (mirror `beginStatements`):
///
///   - **postgres**: `BEGIN ISOLATION LEVEL <phrase>` — one statement, the level rides the BEGIN.
///   - **mysql**: `SET TRANSACTION ISOLATION LEVEL <phrase>` MUST precede `BEGIN` (it scopes the
///     very NEXT transaction only), so this returns TWO statements: the SET, then a bare `BEGIN`.
///   - **sqlite**: SQLite has NO per-transaction isolation-level knob — its isolation is a
///     process/PRAGMA property (`journal_mode=WAL` for snapshot reads), NOT a `BEGIN` clause. So an
///     isolation request on SQLite is a HARD ERROR here (we do NOT silently drop it — that would
///     fake honoring the level). Absent `isolation` SQLite emits a bare `BEGIN`.
///
/// With no `isolation`, every dialect emits a single bare `BEGIN` (the Phase A behavior).
///
/// NB: the actual `BEGIN` is issued by the driver's [`crate::driver::Driver::begin_tx`] (which owns
/// the connection). So this returns the PRELUDE statements to run on the owned connection BEFORE the
/// tx body — for PG the isolation-aware BEGIN REPLACES the plain BEGIN, for MySQL the SET precedes
/// the plain BEGIN. The runtime uses [`isolation_prelude`] (the driver-facing split) to bridge the
/// two; [`begin_statements`] is retained as the TS-parity / conformance-facing SQL-text form.
pub fn begin_statements(
    dialect: Dialect,
    isolation: Option<IsolationLevel>,
) -> Result<Vec<String>, SqlFailure> {
    let Some(level) = isolation else {
        return Ok(vec!["BEGIN".to_string()]);
    };
    let phrase = level.phrase();
    match dialect {
        Dialect::Postgres => Ok(vec![format!("BEGIN ISOLATION LEVEL {phrase}")]),
        // The SET scopes ONLY the next tx; it must be issued before BEGIN, on the SAME connection.
        Dialect::Mysql => Ok(vec![
            format!("SET TRANSACTION ISOLATION LEVEL {phrase}"),
            "BEGIN".to_string(),
        ]),
        Dialect::Sqlite => Err(SqlFailure::new(format!(
            "scp tx: SQLite does not support a per-transaction isolation level ('{phrase}'). \
             SQLite isolation is a connection/PRAGMA property (e.g. journal_mode=WAL for snapshot \
             reads), not a BEGIN clause — set it on the connection, and omit \
             TransactionOptions.isolation for SQLite."
        ))),
    }
}

/// The isolation prelude split into (before-BEGIN, after-BEGIN) statements the driver runs around
/// its own `BEGIN` (Phase B / #82). This is the DRIVER-facing form of [`begin_statements`]: because
/// each driver's [`crate::driver::Driver::begin_tx`] issues the plain `BEGIN` itself, the isolation
/// SET is delivered as prelude statements it runs BEFORE (MySQL — the SET scopes the next tx) or
/// AFTER (Postgres — the SET is valid as the first in-tx statement) that `BEGIN`.
///
///   - **postgres**: `([], ["SET TRANSACTION ISOLATION LEVEL <phrase>"])` — runs post-BEGIN.
///   - **mysql**: `(["SET TRANSACTION ISOLATION LEVEL <phrase>"], [])` — runs pre-BEGIN.
///   - **sqlite** with isolation: a HARD ERROR (no per-tx level); no isolation ⇒ both empty.
///
/// No isolation ⇒ `([], [])` for every dialect (the Phase A bare `BEGIN`, byte-identical).
pub fn isolation_prelude(
    dialect: Dialect,
    isolation: Option<IsolationLevel>,
) -> Result<(Vec<String>, Vec<String>), SqlFailure> {
    let Some(level) = isolation else {
        return Ok((Vec::new(), Vec::new()));
    };
    let set = format!("SET TRANSACTION ISOLATION LEVEL {}", level.phrase());
    match dialect {
        Dialect::Postgres => Ok((Vec::new(), vec![set])),
        Dialect::Mysql => Ok((vec![set], Vec::new())),
        Dialect::Sqlite => Err(SqlFailure::new(format!(
            "scp tx: SQLite does not support a per-transaction isolation level ('{}'). \
             SQLite isolation is a connection/PRAGMA property (e.g. journal_mode=WAL for snapshot \
             reads), not a BEGIN clause — set it on the connection, and omit \
             TransactionOptions.isolation for SQLite.",
            level.phrase()
        ))),
    }
}

// ── TransactionOptions (the Phase B public option shape) ──────────────────────

/// Options for a transaction (the Phase B contract; mirrors v1 `TransactionOptions` in `types.rs`
/// plus the new `isolation`, and the TS `TransactionOptions`). Every field has a stable default via
/// [`TransactionOptions::default`]; the field names + defaults match the other ports EXACTLY.
#[derive(Debug, Clone)]
pub struct TransactionOptions {
    /// Per-transaction isolation level. Issued via [`begin_statements`] on the tx-owned connection
    /// (PG: on BEGIN; MySQL: a preceding SET). `None` ⇒ the engine default. SQLite has no per-tx
    /// level ⇒ passing this on SQLite is an error.
    pub isolation: Option<IsolationLevel>,
    /// Retry the whole tx on a retryable error (deadlock / serialization / connection). Default true.
    pub retry_on_error: bool,
    /// Max attempts before giving up (the FIRST try counts as attempt 1). Default 3.
    pub retry_limit: u32,
    /// Backoff base in ms; attempt k waits `retry_duration_ms * 2^(k-1)` (exponential). Default 200.
    pub retry_duration_ms: u64,
    /// ROLLBACK instead of COMMIT at the end of a SUCCESSFUL body (dry-run / preview): the body runs
    /// and its result is returned, but NO change is committed. A body error still ROLLBACKs +
    /// re-raises as usual. Default false.
    pub rollback_only: bool,
    /// Override the GLOBAL writer-after-transaction setting FOR THIS TRANSACTION (mirror the TS
    /// `TransactionOptions.useWriterAfterTransaction`; v1 parity — `DBModel.transaction` :3103).
    ///
    /// `false` means this transaction's COMMIT does NOT arm writer-stickiness: the reads that follow
    /// go straight back to the reader pool instead of being pinned to the writer for
    /// `writer_sticky_duration`. Use it for a transaction whose writes nobody reads back.
    ///
    /// `true` (the default) ⇒ the GLOBAL setting decides, exactly as before: the arming call lands on
    /// the ctx's [`crate::connection_routing::WriterStickyClock`], which is itself disabled when the
    /// deployment configured `use_writer_after_transaction: false`. So a per-tx `true` cannot switch
    /// stickiness ON against a global `false` (mirror v1 `_shouldUseWriterSticky` :487).
    pub use_writer_after_transaction: bool,
}

impl Default for TransactionOptions {
    /// The Phase B defaults (mirror TS `resolveTxOptions`: retryOnError=true, retryLimit=3,
    /// retryDuration=200). NB: this DIFFERS from the v1 `.rs` `TransactionOptions::default`
    /// (`retry_on_error=false`, `retry_duration_ms=100`) — the v2 Phase B contract (`tx-options.ts`)
    /// is the SSoT the 5 ports mirror, and it defaults retry ON with a 200ms base.
    fn default() -> Self {
        TransactionOptions {
            isolation: None,
            retry_on_error: true,
            retry_limit: 3,
            retry_duration_ms: 200,
            rollback_only: false,
            use_writer_after_transaction: true,
        }
    }
}

// ── Retryable-error classification (per dialect) ──────────────────────────────

/// Whether re-running the whole transaction can succeed: a deadlock, a serialization failure, a lock wait that timed
/// out, or a broken connection. An error the database answered is told apart by its code alone
/// (`docs/architecture.md` §10.6); an error without one, by its text.
// @implements FR-405
pub fn is_retryable_tx_error(error: &(dyn Error + 'static)) -> bool {
    match driver_code(error) {
        Some(DriverCode::Postgres(state)) => {
            matches!(state.as_str(), "40001" | "40P01" | ADMIN_SHUTDOWN)
        }
        Some(DriverCode::Mysql(number)) => matches!(number, 1213 | 1205),
        Some(DriverCode::Sqlite(_)) => false,
        None => {
            is_connection_error(error)
                || says(
                    error,
                    &[
                        "could not serialize access",
                        "deadlock detected",
                        "Deadlock found",
                        "Lock wait timeout exceeded",
                        "try restarting transaction",
                    ],
                )
        }
    }
}

/// Whether the connection broke. The next attempt runs on another one.
pub fn is_connection_error(error: &(dyn Error + 'static)) -> bool {
    match driver_code(error) {
        Some(code) => code == DriverCode::Postgres(ADMIN_SHUTDOWN.into()), // any other code came over a connection that works
        None => {
            database_part(error).any(|e| e.is::<std::io::Error>())
                || says(
                    error,
                    &[
                        "connection closed",                 // tokio-postgres
                        "error communicating with database", // sqlx
                        "connection was closed",
                        "pool has been closed",
                        "Connection terminated",
                        "Connection lost",
                        "PROTOCOL_CONNECTION_LOST",
                        "ECONNRESET",
                        "ECONNREFUSED",
                        "EPIPE",
                    ],
                )
        }
    }
}
/// The server ended this connection (`pg_terminate_backend`, a shutdown, a failover) and answered the statement in
/// flight with it.
const ADMIN_SHUTDOWN: &str = "57P01";

/// Whether one of the database's errors says one of `phrases`. The outermost need not repeat what it wraps.
fn says(error: &(dyn Error + 'static), phrases: &[&str]) -> bool {
    database_part(error).any(|e| {
        let text = e.to_string();
        phrases.iter().any(|p| text.contains(p))
    })
}

// ── A write needs a transaction ───────────────────────────────────────────────

/// Fails a write in a read-only scope (`write_in_read_only_context`), and one without an open transaction
/// (`write_outside_transaction`). Checked before anything reaches the database.
pub fn check_write_allowed(in_transaction: bool, read_only: bool) -> Result<(), SqlFailure> {
    let refuse = |kind: &str, message: &str| {
        Err(SqlFailure {
            kind: kind.into(),
            ..SqlFailure::new(message)
        })
    };
    if read_only {
        return refuse(
            "write_in_read_only_context",
            "A write is not allowed in a read-only scope",
        );
    }
    if !in_transaction {
        return refuse(
            "write_outside_transaction",
            "A write requires a transaction: call it inside transaction()",
        );
    }
    Ok(())
}

// ── Unit tests (no DB) — the contract shapes ───────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_the_phase_b_contract() {
        let o = TransactionOptions::default();
        assert!(o.retry_on_error);
        assert_eq!(o.retry_limit, 3);
        assert_eq!(o.retry_duration_ms, 200);
        assert!(!o.rollback_only);
        assert!(o.isolation.is_none());
    }

    #[test]
    fn begin_statements_per_dialect() {
        assert_eq!(
            begin_statements(Dialect::Postgres, None).unwrap(),
            vec!["BEGIN".to_string()]
        );
        assert_eq!(
            begin_statements(Dialect::Postgres, Some(IsolationLevel::Serializable)).unwrap(),
            vec!["BEGIN ISOLATION LEVEL SERIALIZABLE".to_string()]
        );
        assert_eq!(
            begin_statements(Dialect::Mysql, Some(IsolationLevel::RepeatableRead)).unwrap(),
            vec![
                "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ".to_string(),
                "BEGIN".to_string(),
            ]
        );
        assert_eq!(
            begin_statements(Dialect::Mysql, None).unwrap(),
            vec!["BEGIN".to_string()]
        );
    }

    #[test]
    fn sqlite_isolation_is_a_hard_error() {
        assert!(begin_statements(Dialect::Sqlite, Some(IsolationLevel::Serializable)).is_err());
        // …but a bare BEGIN with no isolation is fine (the Phase A path).
        assert_eq!(
            begin_statements(Dialect::Sqlite, None).unwrap(),
            vec!["BEGIN".to_string()]
        );
    }

    #[test]
    fn a_failure_without_a_code_is_told_apart_by_its_text() {
        let retryable = |text: &str| is_retryable_tx_error(&SqlFailure::new(text));
        assert!(retryable(
            "could not serialize access due to concurrent update"
        ));
        assert!(retryable("deadlock detected"));
        assert!(retryable(
            "Lock wait timeout exceeded; try restarting transaction"
        ));
        assert!(retryable("Connection terminated unexpectedly"));
        assert!(!retryable("duplicate key value violates unique constraint"));
        assert!(!retryable("a value that reads 40001, 1213 and 57P01"));
    }

    #[test]
    fn a_failure_with_a_code_is_told_apart_by_the_code_alone() {
        // SQLite's codes never retry a transaction, whatever the text says.
        let busy = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(5),
            Some("deadlock detected".into()),
        );
        let e = SqlFailure::from_driver("", busy);
        assert_eq!((e.kind.as_str(), e.policy.as_str()), ("retryable", "retry"));
        assert!(!is_retryable_tx_error(&e));
    }

    #[test]
    fn a_read_only_scope_is_refused_first() {
        let kind = |in_transaction, read_only| {
            check_write_allowed(in_transaction, read_only).map_err(|e| e.kind)
        };
        assert_eq!(kind(false, true), Err("write_in_read_only_context".into()));
        assert_eq!(kind(true, true), Err("write_in_read_only_context".into()));
        assert_eq!(kind(false, false), Err("write_outside_transaction".into()));
        assert_eq!(kind(true, false), Ok(()));
    }
}
