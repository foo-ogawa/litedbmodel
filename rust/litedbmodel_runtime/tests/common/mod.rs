//! Shared preconditions and probes for the live-DB integration tests (#168).
//!
//! Each integration test file is its own crate, so this is the one module the live suites can share
//! — the SSoT for "this suite needs a real database", for how each of them REACHES the dockerized
//! PG:5433 / MySQL:3307, for the SERVER-side witness of an open transaction, and for the seam
//! observer that records the statements a boundary issues.

// Every test crate compiles this whole module and uses the part its own suite needs, so an item is
// "unused" from the point of view of the others. Duplicating it per suite instead is what put the
// same open-transaction probe in two files.
#![allow(dead_code)]

use std::sync::{Arc, Mutex};

use litedbmodel_runtime::{
    blocking, create_middleware, for_driver, use_middleware, Driver, ExecutionContext, MysqlDriver,
    Next, PostgresDriver, RunInfo, SeamResult, SqlFailure, SqlHook, StatementIntent, Value,
    WireValue,
};

// ── The functions of the runtime, for tests that are not async ───────────────

pub fn seam_execute(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    intent: &StatementIntent,
) -> Result<Vec<WireValue>, SqlFailure> {
    blocking::wait(litedbmodel_runtime::seam_execute(ctx, sql, params, intent))?
}
pub fn seam_run(
    ctx: &ExecutionContext,
    sql: &str,
    params: &[Value],
    intent: &StatementIntent,
) -> Result<RunInfo, SqlFailure> {
    blocking::wait(litedbmodel_runtime::seam_run(ctx, sql, params, intent))?
}
/// The rows of one statement on `driver` from a thread of its own: outside the transaction and the middleware of the test.
pub fn all(
    driver: Arc<dyn Driver>,
    sql: &str,
    params: &[Value],
) -> Result<Vec<WireValue>, SqlFailure> {
    outside(|| seam_execute(&for_driver(driver), sql, params, &StatementIntent::read()))
}
/// Runs `f` as another thread of the application does: what the test has open is not open there.
pub fn outside<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    std::thread::scope(|s| s.spawn(f).join().unwrap())
}
pub fn with_middleware_scope<R>(f: impl FnOnce() -> R) -> R {
    blocking::wait(litedbmodel_runtime::with_middleware_scope(async { f() })).expect("scope")
}
pub fn pg(conn: &str) -> Arc<PostgresDriver> {
    Arc::new(PostgresDriver::connect(conn).expect("pg connect"))
}
pub fn mysql(url: &str) -> Arc<MysqlDriver> {
    Arc::new(
        blocking::wait(MysqlDriver::connect(url))
            .expect("tokio")
            .expect("mysql connect"),
    )
}
pub trait Ddl {
    fn ddl(&self, statements: &[String]) -> Result<(), SqlFailure>;
}
impl Ddl for PostgresDriver {
    fn ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
        blocking::wait(self.exec_ddl(statements))?
    }
}
impl Ddl for MysqlDriver {
    fn ddl(&self, statements: &[String]) -> Result<(), SqlFailure> {
        blocking::wait(self.exec_ddl(statements))?
    }
}

/// Assert the live-DB gate named `var` is open, panicking with the way to open it if it is not.
///
/// Both suites used to `return` early here instead, and `cargo test` counts an early return as PASS
/// — so `publish-crates.yml` gated a crate release on ten tests that had never executed. The gate is
/// declared in `livedb-gates.env` and loaded by CI; a leg that cannot reach the database FAILS, the
/// same rule the cross-language conformance runner states: NO mock, NO silent skip.
pub fn require_live_db(var: &str) {
    if std::env::var(var).as_deref() != Ok("1") {
        panic!(
            "this suite requires a real database: set {var}=1 (see livedb-gates.env) and bring the \
             docker services up (`npm run docker:livedb:up`). Skipping would report PASS for a test \
             that never ran."
        );
    }
}

/// `k` from the environment, or `d` when it is unset or empty.
pub fn env(k: &str, d: &str) -> String {
    std::env::var(k)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| d.to_string())
}

/// The rust port's OWN MySQL database on the shared docker MySQL, so the other four ports running
/// the same stack never collide with it (`test/fixtures/livedb-grants.sql` creates the `scp_%`
/// family and grants `testuser` all of it).
pub const MYSQL_DB: &str = "scp_rust";

pub fn pg_conn_string() -> String {
    format!(
        "host={} port={} user={} password={} dbname={}",
        env("TEST_DB_HOST", "localhost"),
        env("TEST_DB_PORT", "5433"),
        env("TEST_DB_USER", "testuser"),
        env("TEST_DB_PASSWORD", "testpass"),
        env("TEST_DB_NAME", "testdb"),
    )
}

pub fn mysql_url() -> String {
    format!(
        "mysql://{}:{}@{}:{}/{}",
        env("TEST_MYSQL_USER", "testuser"),
        env("TEST_MYSQL_PASSWORD", "testpass"),
        env("TEST_MYSQL_HOST", "127.0.0.1"),
        env("TEST_MYSQL_PORT", "3307"),
        MYSQL_DB,
    )
}

/// The MySQL PROBE's own connection. `information_schema.innodb_trx` — the only server-side witness
/// of an open transaction — requires the `PROCESS` privilege, which `testuser` does not have
/// (`test/fixtures/livedb-grants.sql` grants it the `scp_%` databases only, and the runtime under
/// test needs nothing more). So the probe alone connects as root, exactly as the compose healthcheck
/// does (`docker-compose.test.yml:64,73`).
pub fn mysql_probe_url() -> String {
    format!(
        "mysql://{}:{}@{}:{}/{}",
        env("TEST_MYSQL_ROOT_USER", "root"),
        env("TEST_MYSQL_ROOT_PASSWORD", "rootpass"),
        env("TEST_MYSQL_HOST", "127.0.0.1"),
        env("TEST_MYSQL_PORT", "3307"),
        MYSQL_DB,
    )
}

/// How many connections hold an OPEN transaction, asked of the SERVER — the one witness a pool
/// cannot talk its caller out of. One per dialect, for [`open_tx_count`].
pub const PG_OPEN_TX: &str =
    "SELECT count(*) AS c FROM pg_stat_activity WHERE state='idle in transaction'";
/// Only the connections of this port: the server is shared with the others.
pub const MYSQL_OPEN_TX: &str = "SELECT COUNT(*) AS c FROM information_schema.innodb_trx t \
     JOIN information_schema.processlist p ON p.ID = t.trx_mysql_thread_id WHERE p.DB = 'scp_rust'";

/// The first cell of the first row, as an i64 — a `COUNT(*)` probe's whole result.
pub fn first_i64(rows: &[WireValue]) -> i64 {
    match rows.first() {
        Some(WireValue::Row(r)) => match r.entries.first().map(|(_, v)| v) {
            Some(WireValue::Int(n)) => *n,
            Some(WireValue::Float(f)) => *f as i64,
            Some(WireValue::Str(s)) => s.parse().unwrap_or(-1),
            _ => -1,
        },
        _ => -1,
    }
}

/// How many connections hold an OPEN transaction, per the server, waiting up to ~5s for it to reach
/// zero. The wait is slack for the SERVER's own bookkeeping (a PG backend publishes `idle` just after
/// it answers the COMMIT/ROLLBACK), not for the runtime: a connection handed back to the pool with a
/// transaction still open holds it for as long as it sits there, so no amount of waiting turns that
/// red green.
///
/// Each reading is taken 150ms after the previous one. MySQL's `information_schema.innodb_trx` is a
/// snapshot the server refreshes only when it is read more than 100ms after its last refresh, so a
/// reading taken sooner can predate the transaction it is asked about and report 0.
pub fn open_tx_count(probe: &ExecutionContext, sql: &str) -> i64 {
    let mut last = -1;
    for _ in 0..34 {
        std::thread::sleep(std::time::Duration::from_millis(150));
        last = first_i64(&seam_execute(probe, sql, &[], &StatementIntent::read()).expect("probe"));
        if last == 0 {
            return 0;
        }
    }
    last
}

/// Records every statement of the running scope, in order: the only place that sees the BEGIN and COMMIT the runtime
/// issues itself.
pub fn observe(log: &Arc<Mutex<Vec<String>>>) {
    struct Observer(Arc<Mutex<Vec<String>>>);
    impl SqlHook for Observer {
        async fn wrap(
            &self,
            sql: &str,
            params: &[Value],
            next: Next<'_>,
        ) -> Result<SeamResult, SqlFailure> {
            self.0.lock().unwrap().push(sql.to_string());
            next.run(sql, params).await
        }
    }
    use_middleware(&create_middleware(
        Some(Observer(log.clone())),
        None::<fn()>,
    ));
}
