//! litedbmodel v2 SCP — the **tx-completeness contract** (Phase B / #82, rust port of
//! `src/scp/tx-options.ts`): the [`TransactionOptions`] shape + defaults, the [`IsolationLevel`]
//! enum + per-dialect isolation-level SQL, the retryable-error classifier, and the write=tx guard
//! errors ([`WriteOutsideTransactionError`] / [`WriteInReadOnlyContextError`]).
//!
//! This is the rust mirror of the Phase B **API REFERENCE** (`tx-options.ts`, #81): the option
//! field names + defaults, guard-error semantics, isolation-level→SQL mapping per dialect,
//! retryable-error classification, and retry-loop policy all match that contract exactly. It is
//! dialect-neutral and driver-agnostic on purpose: [`crate::seam::transaction`] consumes it;
//! nothing here touches a connection. It layers the options/guards/retry/isolation on top of the
//! Phase A [`crate::seam::ExecutionContext`] + owned-connection ownership
//! ([`crate::seam::with_transaction_decided`]); it does NOT re-implement connection
//! ownership. It mirrors v1 `litedbmodel.rs` `transaction_with_options` (`handler.rs:216`) + the v1
//! `TransactionOptions` (`types.rs:299`) + the write=tx guard (`model.rs:1045`) but on the SCP seam.

use crate::errors::{failure_of_db_code, SqlError, SqlFailure};

// ── Isolation level (the portable enum + per-dialect SQL) ─────────────────────

/// The three portable SQL isolation levels the tx API exposes (matching the v2 public surface).
/// READ UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ
/// COMMITTED) nor a correctness-minded default wants it, and omitting it keeps the ports' enum
/// identical. The value maps to the canonical SQL phrase via [`IsolationLevel::phrase`].
// @implements TX-10-1
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IsolationLevel {
    /// `READ COMMITTED` — a statement sees rows committed before it began (no dirty reads).
    ReadCommitted,
    /// `REPEATABLE READ` — a re-read inside one tx sees the SAME snapshot (no non-repeatable reads).
    RepeatableRead,
    /// `SERIALIZABLE` — the strongest level; concurrent txs serialize (PG raises 40001 on write-skew).
    Serializable,
}

// @implements TX-10-1
impl IsolationLevel {
    /// The canonical SQL phrase for this level (e.g. `SERIALIZABLE`). Mirrors `isolationPhrase`.
    // @implements TX-10-1
    pub fn phrase(self) -> &'static str {
        match self {
            IsolationLevel::ReadCommitted => "READ COMMITTED",
            IsolationLevel::RepeatableRead => "REPEATABLE READ",
            IsolationLevel::Serializable => "SERIALIZABLE",
        }
    }
}

/// The dialect a tx runs against (the isolation-SQL is per-dialect). Mirrors the makeSQL `Dialect`.
// @implements TX-10-1
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Postgres,
    Sqlite,
}

// @implements TX-10-1
impl Dialect {
    /// Parse the dialect name the bundle carries (fail-closed on an unknown value).
    // @implements TX-10-1
    pub fn parse(name: &str) -> Result<Dialect, SqlFailure> {
        match name {
            "postgres" => Ok(Dialect::Postgres),
            "sqlite" => Ok(Dialect::Sqlite),
            other => Err(tx_failure(&format!("scp tx: unknown dialect '{other}'"))),
        }
    }
}

/// The isolation prelude split into (before-BEGIN, after-BEGIN) statements the driver runs around
/// its own `BEGIN` (Phase B / #82): because
/// each driver's [`crate::driver::Driver::begin_tx`] issues the plain `BEGIN` itself, the isolation
/// SET is delivered as prelude statements it runs BEFORE (MySQL — the SET scopes the next tx) or
/// AFTER (Postgres — the SET is valid as the first in-tx statement) that `BEGIN`.
///
///   - **postgres**: `([], ["SET TRANSACTION ISOLATION LEVEL <phrase>"])` — runs post-BEGIN.
///   - **sqlite** with isolation: a HARD ERROR (no per-tx level); no isolation ⇒ both empty.
///
/// No isolation ⇒ `([], [])` for every dialect (the Phase A bare `BEGIN`, byte-identical).
// @implements TX-10-1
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
        Dialect::Sqlite => Err(tx_failure(&format!(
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
// @implements TX-10, TX-10-1, API-1
#[derive(Debug, Clone)]
pub struct TransactionOptions {
    /// Per-transaction isolation level. Issued via [`isolation_prelude`] on the tx-owned connection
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
    /// The connection the transaction runs on, instead of taking one ([`crate::DBModel::acquire_connection`]). The
    /// transaction does not release it. A connection error on it is not retried, and a deadlock is retried on the same
    /// connection. Inside a transaction it is the connection of that transaction, or a failure.
    pub connection: Option<crate::AcquiredConnection>,
}

// @implements TX-10
impl Default for TransactionOptions {
    /// The Phase B defaults (mirror TS `resolveTxOptions`: retryOnError=true, retryLimit=3,
    /// retryDuration=200). NB: this DIFFERS from the v1 `.rs` `TransactionOptions::default`
    /// (`retry_on_error=false`, `retry_duration_ms=100`) — the v2 Phase B contract (`tx-options.ts`)
    /// is the SSoT the 5 ports mirror, and it defaults retry ON with a 200ms base.
    // @implements TX-10
    fn default() -> Self {
        TransactionOptions {
            isolation: None,
            retry_on_error: true,
            retry_limit: 3,
            retry_duration_ms: 200,
            rollback_only: false,
            connection: None,
        }
    }
}

// ── Retryable-error classification (per dialect) ──────────────────────────────

/// Is `error` a RETRYABLE transaction failure — a deadlock, a serialization failure, or a broken
/// connection — for which re-running the whole transaction can succeed? A failure the database gave a
/// number ([`SqlFailure::db_code`]: PG `SQLSTATE`, MySQL `errno`) is decided by that number only; the v1
/// message substrings decide only a failure without one (mirrors TS `isRetryableTxError`). A data
/// conflict (unique/FK/check) is NOT retryable — re-running would fail identically.
///
/// Codes (per dialect):
///   - **postgres** SQLSTATE: `40001` serialization_failure, `40P01` deadlock_detected.
///   - **connection errors** (either dialect): a dropped/reset/refused connection is retryable
///     (reconnect on the next attempt) — [`is_connection_error`].
// @implements TX-14, TX-1
pub fn is_retryable_tx_error(error: &SqlFailure) -> bool {
    if is_connection_error(error) {
        return true;
    }
    if let Some(code) = error.db_code() {
        return failure_of_db_code(&code) == Some("retryable");
    }
    // A failure without a number: the v1 message substrings (driver-version-independent phrasing).
    let m = &error.message;
    m.contains("The transaction might succeed if retried")
        || m.contains("try restarting transaction")
        || m.contains("could not serialize access due to concurrent update")
        || m.contains("could not serialize access")
        || m.contains("Deadlock found")
        || m.contains("deadlock detected")
        || m.contains("Lock wait timeout exceeded")
}

/// Is `error` a broken/stale connection (retryable via reconnect)? A failure the database gave a number
/// ([`SqlFailure::db_code`]) is decided by the number (PG SQLSTATE 57P01 admin_shutdown: the server ended
/// this connection — pg_terminate_backend, a shutdown, a failover — and answers the statement in flight
/// with it before closing); one without a number by a message/-code heuristic matching
/// `src/connection-errors.ts` (`isConnectionError`) — a dropped/reset/refused connection on the next
/// attempt reconnects on a fresh pooled connection. The failure of a generated function or of a transaction is read by its
/// causes.
// @implements TX-8, TX-8-1, TX-14, API-1
pub fn is_connection_error<E: SqlError>(error: &E) -> bool {
    let Some(error) = error.sql_failure() else {
        return false;
    };
    if let Some(code) = error.db_code() {
        return failure_of_db_code(&code) == Some("connection");
    }
    let m = &error.message;
    m.contains("Connection terminated")
        || m.contains("Client has encountered a connection error")
        || m.contains("ECONNRESET")
        || m.contains("ECONNREFUSED")
        || m.contains("Connection lost")
        || m.contains("This socket has been ended by the other party")
        || m.contains("EPIPE")
        || m.contains("PROTOCOL_CONNECTION_LOST")
        // sqlx / tokio-postgres connection-closed phrasings.
        || m.contains("connection closed")
        || m.contains("connection was closed")
        || m.contains("pool has been closed")
}

// ── write=tx guards (mirror v1 `create`/`update`/… guard, model.rs:1045) ───────

/// The write=tx guard error: a write issued OUTSIDE a `transaction()` boundary. Mirrors v1
/// `Error::WriteOutsideTransaction` (`error.rs:25`) + the TS `WriteOutsideTransactionError`. A
/// [`SqlFailure`] with `kind = "write_outside_transaction"` so the runtime surfaces it uniformly.
// @implements TX-9
pub fn write_outside_transaction(operation: &str, model: Option<&str>) -> SqlFailure {
    let on = model.map_or(String::new(), |model| format!(" on {model}"));
    SqlFailure {
        wrapped: None,
        kind: "write_outside_transaction".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: format!(
            "Write operation \"{operation}\"{on} requires a transaction. {USE_TRANSACTION}"
        ),
    }
}

const USE_TRANSACTION: &str = "Use DBModel::transaction to wrap write operations.";

/// [`write_outside_transaction`] for a write issued after the transaction function ended its transaction with a COMMIT or a
/// ROLLBACK of its own.
// @implements TX-9
pub(crate) fn write_after_own_end(operation: &str) -> SqlFailure {
    let mut failure = write_outside_transaction(operation, None);
    failure.message = failure.message.replace(
        USE_TRANSACTION,
        &format!("The function ended its transaction with a COMMIT or a ROLLBACK of its own: open another one. {USE_TRANSACTION}"),
    );
    failure
}

/// A statement issued OUTSIDE a request scope: SQL runs only inside one, so that the requests of a
/// process do not share a connection by accident and each keeps its own. Mirrors the TS
/// `SqlOutsideScopeError`. A [`SqlFailure`] with `kind = "sql_outside_scope"`. The message names the one
/// line to add: `Middleware::run(|| …)` around the work of a batch or a worker, or
/// `.layer(LiteDBModelLayer::new())` on the web server.
// @implements REQ-1
pub fn sql_outside_scope_error() -> SqlFailure {
    SqlFailure {
        wrapped: None,
        kind: "sql_outside_scope".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: "litedbmodel: SQL outside a request scope — wrap the work in Middleware::run(|| …) \
                  (batch, worker), or add .layer(LiteDBModelLayer::new()) to the web server and run \
                  its SQL through web::blocking"
            .into(),
    }
}

/// The write=tx guard error: a write issued in a READ-ONLY scope. Mirrors v1
/// `Error::WriteInReadOnlyContext` (`error.rs:28`) + the TS `WriteInReadOnlyContextError`.
// @implements RW-3
pub fn write_in_read_only(operation: &str, model: Option<&str>) -> SqlFailure {
    let on = model.map_or(String::new(), |model| format!(" on {model}"));
    SqlFailure {
        wrapped: None,
        kind: "write_in_read_only_context".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: format!("Write operation \"{operation}\"{on} is not allowed in read-only context"),
    }
}

/// Enforce the write=tx guard (mirror v1 `create`/`update`/`delete` guard, `model.rs:1045-1056`, +
/// the TS `checkWriteAllowed`): a write in a read-only scope → [`write_in_read_only`]; a write with
/// NO active transaction → [`write_outside_transaction`]. Called at every write ENTRY BEFORE any
/// SQL. The order matches v1: read-only is checked FIRST (the more specific rejection).
///
/// `in_transaction` / `read_only` come from the CALLER's [`crate::seam::ExecutionContext`]
/// (the explicit-ctx analogue of the TS async-local markers): a write inside `transaction()` runs
/// with a tx-scoped ctx (`in_transaction = true`), a bare write with a base ctx (`false`).
// @implements TX-9, RW-3
pub fn check_write_allowed(
    operation: &str,
    model: Option<&str>,
    in_transaction: bool,
    read_only: bool,
) -> Result<(), SqlFailure> {
    if read_only {
        return Err(write_in_read_only(operation, model));
    }
    if !in_transaction {
        return Err(write_outside_transaction(operation, model));
    }
    Ok(())
}

/// A plain tx-layer [`SqlFailure`] (unknown dialect / unsupported isolation).
// @implements TX-10-1
fn tx_failure(message: &str) -> SqlFailure {
    SqlFailure {
        wrapped: None,
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: message.to_string(),
    }
}

// ── Unit tests (no DB) — the contract shapes ───────────────────────────────────

/// Transaction state after a control statement, or None when it stays unchanged.
// @implements TX-10
pub(crate) fn tx_effect(sql: &str) -> Option<bool> {
    let upper = sql.trim().trim_end_matches(';').to_ascii_uppercase();
    let mut words = upper.split_ascii_whitespace();
    match words.next()? {
        "BEGIN" => Some(true),
        "START" if words.next() == Some("TRANSACTION") => Some(true),
        "COMMIT" | "ROLLBACK" => {
            let mut tail = words.peekable();
            if tail.peek() == Some(&"WORK") {
                tail.next();
            }
            match (tail.next(), tail.next(), tail.next(), tail.next()) {
                (None, None, None, None) | (Some("AND"), Some("NO"), Some("CHAIN"), None) => {
                    Some(false)
                }
                (Some("AND"), Some("CHAIN"), None, None) => Some(true),
                _ => None,
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // @verifies TX-10
    #[test]
    fn defaults_match_the_phase_b_contract() {
        let o = TransactionOptions::default();
        assert!(o.retry_on_error);
        assert_eq!(o.retry_limit, 3);
        assert_eq!(o.retry_duration_ms, 200);
        assert!(!o.rollback_only);
        assert!(o.isolation.is_none());
    }

    // @verifies TX-10-1
    #[test]
    fn sqlite_isolation_is_a_hard_error() {
        assert!(isolation_prelude(Dialect::Sqlite, Some(IsolationLevel::Serializable)).is_err());
        assert_eq!(
            isolation_prelude(Dialect::Sqlite, None).unwrap(),
            (vec![], vec![])
        );
    }

    fn err(msg: &str) -> SqlFailure {
        SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: msg.into(),
        }
    }

    // @verifies TX-14
    #[test]
    fn retryable_classification() {
        // PG serialization / deadlock (SQLSTATE in the message).
        assert!(is_retryable_tx_error(&err(
            "postgres tx execute: db error: ERROR: could not serialize access due to concurrent update (SQLSTATE 40001)"
        )));
        assert!(is_retryable_tx_error(&err("deadlock detected (40P01)")));
        // Connection error → retryable.
        assert!(is_retryable_tx_error(&err(
            "Connection terminated unexpectedly"
        )));
        // A data conflict is NOT retryable.
        assert!(!is_retryable_tx_error(&err(
            "duplicate key value violates unique constraint (SQLSTATE 23505)"
        )));
        assert!(!is_retryable_tx_error(&err("some unrelated driver error")));
    }

    /// A failure without a number is decided by the phrasing of its text, never by the digits in it.
    // @verifies TX-14
    #[test]
    fn a_failure_without_a_number_is_not_retried_for_the_digits_in_its_text() {
        for m in [
            "Duplicate entry '1213' for key 'users.code'",
            "Duplicate entry '1205' for key 'users.code'",
            "value 40001 is out of range",
            "no row with code 40P01",
            "no row with code SQLSTATE 57P01",
        ] {
            assert!(!is_retryable_tx_error(&err(m)), "{m}");
        }
    }

    // @verifies RW-3, TX-9
    #[test]
    fn guard_order_read_only_first() {
        // Read-only is rejected FIRST (more specific), even with no active tx.
        let e = check_write_allowed("INSERT", Some("users"), false, true).unwrap_err();
        assert_eq!(e.kind, "write_in_read_only_context");
        // No active tx (not read-only) → outside-transaction.
        let e = check_write_allowed("INSERT", Some("users"), false, false).unwrap_err();
        assert_eq!(e.kind, "write_outside_transaction");
        // Inside a tx (not read-only) → allowed.
        assert!(check_write_allowed("INSERT", Some("users"), true, false).is_ok());
    }
}
