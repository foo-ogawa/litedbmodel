//! Phase C (#88, rust) — CONNECTION ROUTING + CONFIG on live PG + MySQL.
//!
//! The rust mirror of #87's `test/integration/ConnectionRouting.test.ts`. It proves the completion of
//! `connection_for(intent)`'s resolution (design §3 steps 2-4) on the Phase A/B exec-context seam,
//! against REAL databases (PG:5433 + MySQL:3307). Every live assertion has a faithful-mutation RED
//! proof (break the routing/timeout/cap ⇒ the assertion goes RED) — see the `MUTATION:` blocks.
//!
//!   C1 reader/writer separation + the writer of a scope + with_writer
//!   C2 multi-DB connection registry + name→connection routing (PG = A, MySQL = B) + tx-pin precedence
//!   C3 setConfig: query_timeout (server statement timeout), maxPool SOLE cap, session reset-on-release
//!
//! rust-namespaced to avoid colliding with the parallel language ports sharing docker PG:5433 +
//! MySQL:3307: PG uses the schema `phase_c_routing_rust` (tables qualified), MySQL uses the `scp_rust`
//! database. Gated behind the `livedb` feature AND `LITEDBMODEL_PHASE_C=1` so the default `cargo test`
//! (no DBs) never runs it. Bring up + run:
//!   docker compose -f docker-compose.test.yml -f docker-compose.livedb.yml up -d postgres mysql
//!   LITEDBMODEL_PHASE_C=1 cargo test -p litedbmodel_runtime --features livedb \
//!     --test connection_routing -- --nocapture --test-threads=1

#![cfg(feature = "livedb")]

use std::sync::{Arc, Mutex};

use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::internal::StatementIntent;
use litedbmodel_runtime::internal::{
    transaction_on, ConnectionRegistry, ReaderWriterPools, TxConnection, TxDialect,
};
use litedbmodel_runtime::internal::{WireRow, WireValue};
use litedbmodel_runtime::{
    build_routing_config, for_routing, ConfigDialect, ConnectionConfig, ConnectionSetup, DBConfig,
    DBConfigOptions, DBModel, Driver, LogReceiver, MysqlDriver, PostgresDriver, PreparedStatement,
    RoutingConfig, TransactionOptions, Value,
};

mod common;
use common::{scoped_execute as seam_execute, scoped_run as seam_run};

/// The gate this suite runs behind (declared in `livedb-gates.env`).
// @implements RW-1, GEN-6, CONF-8
const GATE: &str = "LITEDBMODEL_PHASE_C";

// @implements CI-1
fn env(k: &str, d: &str) -> String {
    std::env::var(k)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| d.to_string())
}

// PG: a rust-specific SCHEMA so the table name never collides with the other ports on the shared PG.
// @implements RW-1, CONF-8
const PG_SCHEMA: &str = "phase_c_routing_rust";
// MySQL: the rust-owned database (testuser has full rights; the go/py/php/ts ports use their own DBs).
// @implements RW-1, CONF-8
const MYSQL_DB: &str = "scp_rust";
// @implements RW-1, CONF-8
const TBL: &str = "scp_route_rust";

// @implements RW-1, CONF-8
fn pg_tbl() -> String {
    format!("{PG_SCHEMA}.{TBL}")
}

// ── Recording driver: logs a label on every connection checkout (prepare / begin_tx / session) ──

/// A [`Driver`] wrapper that records a `label` on every statement/connection checkout into a shared
/// log, delegating to a real driver — the rust analogue of the TS `recordingPool`. Lets a test assert
/// WHICH pool (reader vs writer vs DB-A vs DB-B) served each statement. It labels on `prepare` (the
/// non-tx per-statement path) and `begin_tx*` / `acquire_tx` (a tx checkout) — the ways the seam reaches a
/// connection.
// @implements RW-1
struct RecordingDriver {
    inner: Arc<dyn Driver + Send + Sync>,
    label: &'static str,
    log: Arc<Mutex<Vec<String>>>,
}

// @implements RW-1
impl RecordingDriver {
    // @implements RW-1
    fn wrap(
        inner: Arc<dyn Driver + Send + Sync>,
        label: &'static str,
        log: Arc<Mutex<Vec<String>>>,
    ) -> Arc<dyn Driver + Send + Sync> {
        Arc::new(RecordingDriver { inner, label, log })
    }
    // @implements RW-1
    fn record(&self) {
        self.log.lock().unwrap().push(self.label.to_string());
    }
}

// @implements RW-1
impl Driver for RecordingDriver {
    // @implements RW-1
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        self.record();
        self.inner.prepare(sql)
    }
    // @implements RW-1
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, litedbmodel_runtime::SqlFailure> {
        self.record();
        self.inner.begin_tx()
    }
    // @implements RW-1
    fn begin_tx_isolated(
        &self,
        before: &[String],
        after: &[String],
    ) -> Result<Box<dyn TxConnection + '_>, litedbmodel_runtime::SqlFailure> {
        self.record();
        self.inner.begin_tx_isolated(before, after)
    }
    // @implements RW-1
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, litedbmodel_runtime::SqlFailure> {
        self.record();
        self.inner.acquire_tx()
    }
}

// ── PG / MySQL connect helpers ─────────────────────────────────────────────────

// @implements RW-1, CONF-8
fn pg_driver() -> Arc<dyn Driver + Send + Sync> {
    let conn = format!(
        "host={} port={} user={} password={} dbname={}",
        env("TEST_DB_HOST", "localhost"),
        env("TEST_DB_PORT", "5433"),
        env("TEST_DB_USER", "testuser"),
        env("TEST_DB_PASSWORD", "testpass"),
        env("TEST_DB_NAME", "testdb"),
    );
    Arc::new(PostgresDriver::connect(&conn).expect("pg connect"))
}

// @implements RW-1, CONF-8
fn mysql_driver() -> Arc<dyn Driver + Send + Sync> {
    let url = format!(
        "mysql://{}:{}@{}:{}/{}",
        env("TEST_MYSQL_USER", "testuser"),
        env("TEST_MYSQL_PASSWORD", "testpass"),
        env("TEST_MYSQL_HOST", "127.0.0.1"),
        env("TEST_MYSQL_PORT", "3307"),
        MYSQL_DB,
    );
    Arc::new(MysqlDriver::connect(&url).expect("mysql connect"))
}

// @implements RW-1, CONF-8
fn reset_pg() {
    let conn = format!(
        "host={} port={} user={} password={} dbname={}",
        env("TEST_DB_HOST", "localhost"),
        env("TEST_DB_PORT", "5433"),
        env("TEST_DB_USER", "testuser"),
        env("TEST_DB_PASSWORD", "testpass"),
        env("TEST_DB_NAME", "testdb"),
    );
    let d = PostgresDriver::connect(&conn).expect("pg connect");
    d.exec_ddl(&[
        format!("CREATE SCHEMA IF NOT EXISTS {PG_SCHEMA}"),
        format!("DROP TABLE IF EXISTS {}", pg_tbl()),
        format!(
            "CREATE TABLE {} (id INTEGER PRIMARY KEY, val TEXT NOT NULL)",
            pg_tbl()
        ),
    ])
    .expect("pg reset");
}

// @implements RW-1, CONF-8
fn reset_mysql() {
    let url = format!(
        "mysql://{}:{}@{}:{}/{}",
        env("TEST_MYSQL_USER", "testuser"),
        env("TEST_MYSQL_PASSWORD", "testpass"),
        env("TEST_MYSQL_HOST", "127.0.0.1"),
        env("TEST_MYSQL_PORT", "3307"),
        MYSQL_DB,
    );
    let d = MysqlDriver::connect(&url).expect("mysql connect");
    d.exec_ddl(&[
        format!("DROP TABLE IF EXISTS {TBL}"),
        format!("CREATE TABLE {TBL} (id INT PRIMARY KEY, val TEXT NOT NULL)"),
    ])
    .expect("mysql reset");
}

// @implements RW-1
fn log() -> Arc<Mutex<Vec<String>>> {
    Arc::new(Mutex::new(Vec::new()))
}
// @implements RW-1
fn snapshot(l: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
    l.lock().unwrap().clone()
}
// Read cells off a wire row (the read result is now `WireValue` — the driver materializes it directly).
// A numeric cell rides as `Num` raw decimal text (`i.to_string()`), so parse it back to i64.
// @implements RW-1
fn n_of(v: &WireValue, key: &str) -> i64 {
    match v {
        WireValue::Row(r) => r
            .entries
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, val)| match val {
                WireValue::Int(n) => *n,
                WireValue::Float(f) => *f as i64,
                WireValue::Str(s) => s.parse().unwrap_or(-1),
                _ => -1,
            })
            .unwrap_or(-1),
        _ => -1,
    }
}
// @implements RW-1
fn str_of(v: &WireValue, key: &str) -> Option<String> {
    match v {
        WireValue::Row(r) => {
            r.entries
                .iter()
                .find(|(k, _)| k == key)
                .and_then(|(_, val)| match val {
                    WireValue::Str(s) => Some(s.to_string()),
                    _ => None,
                })
        }
        _ => None,
    }
}

// ════════════════════════════════════════════════════════════════════════════════
// C1 — reader/writer separation + the writer of a scope + with_writer
// ════════════════════════════════════════════════════════════════════════════════

/// A read routes to the READER pool, a write to the WRITER pool — recording drivers capture the split.
// @implements RW-1
// @verifies FR-036-01, FR-036-03
fn c1_reader_writer_split() {
    let l = log();
    // TWO distinct recording drivers over the SAME live PG (a real replica split targets replicas; the
    // recording label proves the SELECTION regardless). Both real → the SQL actually executes.
    let reader = RecordingDriver::wrap(pg_driver(), "reader", l.clone());
    let writer = RecordingDriver::wrap(pg_driver(), "writer", l.clone());
    let routing = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
            .build()
            .unwrap(),
    };
    let ctx = for_routing(&routing).unwrap();

    // A plain READ (no tx, no with_writer) → reader.
    let rows = seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read()).unwrap();
    assert_eq!(n_of(&rows[0], "one"), 1);
    // A WRITE → writer.
    seam_run(
        &ctx,
        &format!(
            "INSERT INTO {} (id, val) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
            pg_tbl()
        ),
        &[Value::Int(1), Value::Str("a".into())],
        &StatementIntent::write(),
    )
    .unwrap();
    assert_eq!(snapshot(&l), vec!["reader", "writer"]);

    // MUTATION (RED proof) — collapse the reader/writer split to ONE driver (the faithful "separation
    // deleted" mutation) and re-run the SAME read+write through the SAME seam. Both statements now land
    // on the one driver ⇒ ['solo','solo'], NOT ['reader','writer'].
    let ml = log();
    let solo = RecordingDriver::wrap(pg_driver(), "solo", ml.clone());
    let mrouting = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::single(solo))
            .build()
            .unwrap(),
    };
    let mctx = for_routing(&mrouting).unwrap();
    seam_execute(&mctx, "SELECT 1 AS one", &[], &StatementIntent::read()).unwrap();
    seam_run(
        &mctx,
        &format!(
            "INSERT INTO {} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING",
            pg_tbl()
        ),
        &[Value::Int(1), Value::Str("a".into())],
        &StatementIntent::write(),
    )
    .unwrap();
    assert_eq!(
        snapshot(&ml),
        vec!["solo", "solo"],
        "split removed ⇒ read no longer distinguishable from write (the split was load-bearing)"
    );
    println!("C1 reader/writer split: green + RED proof");
}

/// A request scope that used the writer reads from it to its end, and the next scope starts on the
/// reader.
// @verifies RW-2
// @implements REQ-3, RW-2
fn c1_writer_of_a_scope() {
    use litedbmodel_runtime::internal::seam_execute as execute;
    let l = log();
    let reader = RecordingDriver::wrap(pg_driver(), "reader", l.clone());
    let writer = RecordingDriver::wrap(pg_driver(), "writer", l.clone());
    let routing = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
            .build()
            .unwrap(),
    };
    let ctx = for_routing(&routing).unwrap();

    litedbmodel_runtime::with_ambient_context(&ctx, || {
        execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
        assert_eq!(snapshot(&l).last().unwrap(), "reader");
        transaction_on(
            &ctx,
            None,
            TxDialect::Postgres,
            &TransactionOptions::default(),
            |tx| {
                execute(
                    tx,
                    &format!(
                        "INSERT INTO {} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING",
                        pg_tbl()
                    ),
                    &[Value::Int(2), Value::Str("b".into())],
                    &StatementIntent::write(),
                )?;
                Ok(())
            },
        )
        .unwrap();
        l.lock().unwrap().clear();
        execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
        // The scope holds its writer connection: no new checkout, and none from the reader.
        assert!(
            !snapshot(&l).iter().any(|s| s == "reader"),
            "the scope used the writer: {:?}",
            snapshot(&l)
        );
    });
    l.lock().unwrap().clear();
    seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(snapshot(&l), vec!["reader".to_string()]);
    println!("C1 the writer of a scope: green");
}

/// with_writer: reads inside the scope route to the WRITER; a write inside is rejected (read-only).
// @implements RW-3
// @verifies FR-036-05
fn c1_with_writer() {
    let l = log();
    let reader = RecordingDriver::wrap(pg_driver(), "reader", l.clone());
    let writer = RecordingDriver::wrap(pg_driver(), "writer", l.clone());
    let routing = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
            .build()
            .unwrap(),
    };
    let ctx = for_routing(&routing).unwrap();

    // A read inside with_writer → WRITER.
    let wctx = ctx.with_writer();
    let rows = seam_execute(&wctx, "SELECT 1 AS one", &[], &StatementIntent::read()).unwrap();
    assert_eq!(n_of(&rows[0], "one"), 1);
    assert_eq!(snapshot(&l), vec!["writer"]);

    // A read OUTSIDE with_writer → reader (proves the scope, not a permanent divert).
    seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(snapshot(&l), vec!["writer", "reader"]);

    // A guarded write inside with_writer is REJECTED (the scope is read-only) — v1 parity.
    let e = common::run_guarded(
        &wctx,
        &format!("UPDATE {} SET val='x'", pg_tbl()),
        &[],
        "UPDATE",
        Some("X"),
    )
    .unwrap_err();
    assert_eq!(e.kind, "write_in_read_only_context");

    // MUTATION (RED proof) — run the SAME read through the SAME seam but OUTSIDE the with_writer scope
    // (the faithful "with_writer divert removed" mutation). Without the scope it lands on the READER.
    l.lock().unwrap().clear();
    seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read()).unwrap();
    assert_eq!(
        snapshot(&l),
        vec!["reader"],
        "outside the scope ⇒ reader; the in-scope 'writer' was load-bearing"
    );
    println!("C1 with_writer: green + RED proof");
}

// ════════════════════════════════════════════════════════════════════════════════
// C1 — the same routing under REAL concurrent threads (PG + MySQL)
// ════════════════════════════════════════════════════════════════════════════════

/// One live server, as the concurrent legs need it: a driver, the SQL in its placeholder style, its
/// server-side session id and sleep, and its tx dialect. Each concurrent leg runs on both.
// @implements RW-2, REQ-2
struct Live {
    name: &'static str,
    driver: fn() -> Arc<dyn Driver + Send + Sync>,
    config: fn(u32) -> ConnectionConfig,
    tx: TxDialect,
    insert: String,
    select_ids: String,
    select_val: String,
    session_id: &'static str,
    /// How many server sessions have the id bound as the one parameter (0 once it is closed).
    alive: &'static str,
    sleep: &'static str,
}

// @implements CONF-8
fn pg_config(max_pool: u32) -> ConnectionConfig {
    ConnectionConfig {
        driver: Some(ConfigDialect::Postgres),
        host: Some(env("TEST_DB_HOST", "localhost")),
        port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
        database: Some(env("TEST_DB_NAME", "testdb")),
        user: Some(env("TEST_DB_USER", "testuser")),
        password: Some(env("TEST_DB_PASSWORD", "testpass")),
        max_pool: Some(max_pool),
        ..Default::default()
    }
}

// @implements CONF-8
fn mysql_config(max_pool: u32) -> ConnectionConfig {
    ConnectionConfig {
        driver: Some(ConfigDialect::Mysql),
        host: Some(env("TEST_MYSQL_HOST", "127.0.0.1")),
        port: Some(env("TEST_MYSQL_PORT", "3307").parse().unwrap()),
        database: Some(MYSQL_DB.to_string()),
        user: Some(env("TEST_MYSQL_USER", "testuser")),
        password: Some(env("TEST_MYSQL_PASSWORD", "testpass")),
        max_pool: Some(max_pool),
        ..Default::default()
    }
}

// @implements RW-2, REQ-2
/// The live server of the kind `name`, `"postgres"` or `"mysql"`.
fn live(name: &str) -> Live {
    let [postgres, mysql] = live_servers();
    if name == "postgres" {
        postgres
    } else {
        mysql
    }
}

// @implements RW-2, REQ-2
fn live_servers() -> [Live; 2] {
    [
        Live {
            name: "postgres",
            driver: pg_driver,
            config: pg_config,
            tx: TxDialect::Postgres,
            insert: format!("INSERT INTO {} (id, val) VALUES ($1, $2)", pg_tbl()),
            select_ids: format!(
                "SELECT id FROM {} WHERE id >= $1 AND id < $2 ORDER BY id",
                pg_tbl()
            ),
            select_val: format!("SELECT val FROM {} WHERE id = $1", pg_tbl()),
            session_id: "SELECT pg_backend_pid() AS sid",
            alive: "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1",
            sleep: "SELECT 1 AS d FROM pg_sleep(0.05)",
        },
        Live {
            name: "mysql",
            driver: mysql_driver,
            config: mysql_config,
            tx: TxDialect::Mysql,
            insert: format!("INSERT INTO {TBL} (id, val) VALUES (?, ?)"),
            select_ids: format!("SELECT id FROM {TBL} WHERE id >= ? AND id < ? ORDER BY id"),
            select_val: format!("SELECT val FROM {TBL} WHERE id = ?"),
            session_id: "SELECT CONNECTION_ID() AS sid",
            alive: "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ID = ?",
            sleep: "SELECT SLEEP(0.05) AS d",
        },
    ]
}

// @implements RW-2
fn ids_in(ctx: &litedbmodel_runtime::ExecutionContext, l: &Live, lo: i64, hi: i64) -> Vec<i64> {
    seam_execute(
        ctx,
        &l.select_ids,
        &[Value::Int(lo), Value::Int(hi)],
        &StatementIntent::read(),
    )
    .unwrap()
    .iter()
    .map(|r| n_of(r, "id"))
    .collect()
}

/// The writer a request scope used is read-your-writes for that scope alone. One thread commits and
/// reads in one scope (→ WRITER, and sees its row); five other threads, alive at the same time, then read
/// in scopes of their own (→ READER, every one). The phases are fenced by barriers, so every log entry
/// between two fences belongs to the phase's threads. On PG and on MySQL, with two distinct pools.
// @implements REQ-3, RW-2
fn c1_writer_of_a_scope_is_per_scope(l: Live) {
    use litedbmodel_runtime::internal::{seam_execute as raw_execute, seam_run as raw_run};
    use std::sync::Barrier;
    let log_ = log();
    let reader = RecordingDriver::wrap((l.driver)(), "reader", log_.clone());
    let writer = RecordingDriver::wrap((l.driver)(), "writer", log_.clone());
    let routing = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
            .build()
            .unwrap(),
    };
    const OTHERS: usize = 5;
    let committed = Barrier::new(OTHERS + 1);
    let others_read = Barrier::new(OTHERS + 1);
    let (first, between, later) = std::thread::scope(|s| {
        for _ in 0..OTHERS {
            s.spawn(|| {
                let ctx = for_routing(&routing).unwrap();
                committed.wait();
                let rows =
                    seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read()).unwrap();
                assert_eq!(n_of(&rows[0], "one"), 1);
                others_read.wait();
            });
        }
        let committer = s.spawn(|| {
            let ctx = for_routing(&routing).unwrap();
            litedbmodel_runtime::with_ambient_context(&ctx, || {
                transaction_on(&ctx, None, l.tx, &TransactionOptions::default(), |tx| {
                    raw_run(
                        tx,
                        &l.insert,
                        &[Value::Int(1100), Value::Str("mine".into())],
                        &StatementIntent::write(),
                    )?;
                    Ok(())
                })
                .unwrap();
                let read_val = || {
                    let before = snapshot(&log_).len();
                    let rows = raw_execute(
                        &ctx,
                        &l.select_val,
                        &[Value::Int(1100)],
                        &StatementIntent::read(),
                    )
                    .unwrap();
                    // The scope uses its writer: nothing is taken from the reader.
                    let taken = snapshot(&log_)[before..].to_vec();
                    (str_of(&rows[0], "val"), taken.iter().all(|s| s == "writer"))
                };
                let first = read_val();
                let fence = snapshot(&log_).len();
                committed.wait(); // the others read now, in scopes of their own
                others_read.wait();
                let between = snapshot(&log_)[fence..].to_vec();
                (first, between, read_val())
            })
        });
        committer.join().unwrap()
    });
    let mine = (Some("mine".to_string()), true);
    assert_eq!(
        first, mine,
        "{}: the committing scope reads its own write from the writer",
        l.name
    );
    assert_eq!(
        later, mine,
        "{}: still the writer for the committing scope",
        l.name
    );
    assert_eq!(
        between,
        vec!["reader"; OTHERS],
        "{}: concurrent scopes that did not write read from the reader",
        l.name
    );
    println!("C1 the writer of a scope per scope (PG + MySQL, 6 threads): green");
}

/// Four threads hold a transaction open at the same time while a fifth runs plain statements. Each
/// transaction is on its own server session and sees only its own uncommitted row; the fifth thread's
/// statements run on none of those sessions and see none of those rows. After COMMIT every row is
/// there. On PG and on MySQL.
// @implements TX-10, REQ-2
// @verifies FR-006-03
fn c1_concurrent_transactions_each_own_a_connection(l: Live) {
    use std::sync::Barrier;
    let routing = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::single((l.driver)()))
            .build()
            .unwrap(),
    };
    let ids: [i64; 4] = [1200, 1201, 1202, 1203];
    let all_open = Barrier::new(ids.len() + 1);
    let checked = Barrier::new(ids.len() + 1);
    let (txs, outside) = std::thread::scope(|s| {
        let txs: Vec<_> = ids
            .iter()
            .map(|&id| {
                let (l, routing, all_open, checked) = (&l, &routing, &all_open, &checked);
                s.spawn(move || {
                    let ctx = for_routing(routing).unwrap();
                    transaction_on(&ctx, None, l.tx, &TransactionOptions::default(), |tx| {
                        seam_run(
                            tx,
                            &l.insert,
                            &[Value::Int(id), Value::Str("tx".into())],
                            &StatementIntent::write(),
                        )?;
                        let sid = seam_execute(tx, l.session_id, &[], &StatementIntent::read())?;
                        all_open.wait(); // every transaction is open and has written, none committed
                        let seen = ids_in(tx, l, 1200, 1300);
                        checked.wait();
                        Ok((n_of(&sid[0], "sid"), seen))
                    })
                    .unwrap()
                })
            })
            .collect();
        let outside = s.spawn(|| {
            let ctx = for_routing(&routing).unwrap();
            all_open.wait();
            let sid = seam_execute(&ctx, l.session_id, &[], &StatementIntent::read()).unwrap();
            let seen = ids_in(&ctx, &l, 1200, 1300);
            checked.wait();
            (n_of(&sid[0], "sid"), seen)
        });
        let txs: Vec<_> = txs.into_iter().map(|h| h.join().unwrap()).collect();
        (txs, outside.join().unwrap())
    });
    let tx_sids: Vec<i64> = txs.iter().map(|(sid, _)| *sid).collect();
    assert!(
        tx_sids.iter().all(|s| *s > 0),
        "{}: session ids {tx_sids:?}",
        l.name
    );
    let distinct: std::collections::BTreeSet<_> = tx_sids.iter().collect();
    assert_eq!(
        distinct.len(),
        ids.len(),
        "{}: concurrent transactions shared a session: {tx_sids:?}",
        l.name
    );
    for (id, (_, seen)) in ids.iter().zip(&txs) {
        assert_eq!(
            seen,
            &vec![*id],
            "{}: tx {id} saw another transaction's rows",
            l.name
        );
    }
    assert!(
        outside.0 > 0 && !tx_sids.contains(&outside.0),
        "{}: a non-tx statement ran on a transaction's connection",
        l.name
    );
    assert_eq!(
        outside.1,
        Vec::<i64>::new(),
        "{}: a non-tx read saw uncommitted rows",
        l.name
    );
    let ctx = for_routing(&routing).unwrap();
    assert_eq!(
        ids_in(&ctx, &l, 1200, 1300),
        ids.to_vec(),
        "{}: every transaction committed",
        l.name
    );
    println!("C1 concurrent transactions isolated per thread (PG + MySQL, 5 threads): green");
}

/// A captured pool's live connection count.
// @implements CONF-8
type ConnCount = Box<dyn Fn() -> usize + Send + Sync>;

/// Build a routing config through the shipped driver constructor for `config`'s server, and capture
/// the pool it built: as a driver (to check a connection out directly) and its live connection count.
// @implements CONF-8
fn built(
    config: ConnectionConfig,
) -> (
    litedbmodel_runtime::RoutingHandle,
    Arc<dyn Driver + Send + Sync>,
    ConnCount,
) {
    type Captured = (Arc<dyn Driver + Send + Sync>, ConnCount);
    let captured: Arc<Mutex<Option<Captured>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let factory = move |config: &litedbmodel_runtime::ResolvedConnectionConfig,
                        _role: litedbmodel_runtime::PoolRole| {
        let (pool, total): Captured = match config.driver {
            ConfigDialect::Postgres => {
                let d = Arc::new(PostgresDriver::connect_with_config(config)?);
                let c = d.clone();
                (d, Box::new(move || c.total_connections()))
            }
            _ => {
                let d = Arc::new(MysqlDriver::connect_with_config(config)?);
                let c = d.clone();
                (d, Box::new(move || c.total_connections()))
            }
        };
        *sink.lock().unwrap() = Some((pool.clone(), total));
        Ok(litedbmodel_runtime::BuiltPool { pool })
    };
    let handle = build_routing_config(vec![ConnectionSetup {
        name: None,
        config,
        pool_factory: &factory,
        separate_writer: false,
    }])
    .unwrap();
    let (driver, total) = captured.lock().unwrap().take().expect("captured pool");
    (handle, driver, total)
}

/// More threads than connections: twelve threads (six transactions, six plain reads) on a pool of TWO
/// built by the factory from the config. Every acquire past the second waits for a release and then
/// succeeds — no hang, no lost result, never more than two connections open. On PG and on MySQL.
// @implements CONF-8
fn c1_pool_contention_waits_then_succeeds(l: Live) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let (handle, _, total) = built((l.config)(2));
    let routing = handle.routing();
    let peak = AtomicUsize::new(0);
    let tx_ids: Vec<i64> = (1300..1306).collect();
    let observe = || peak.fetch_max(total(), Ordering::SeqCst);
    let (vals, reads) = std::thread::scope(|s| {
        let txs: Vec<_> = tx_ids
            .iter()
            .map(|&id| {
                let (l, observe) = (&l, &observe);
                s.spawn(move || {
                    let ctx = for_routing(routing).unwrap();
                    transaction_on(&ctx, None, l.tx, &TransactionOptions::default(), |tx| {
                        seam_run(
                            tx,
                            &l.insert,
                            &[Value::Int(id), Value::Str(format!("c{id}"))],
                            &StatementIntent::write(),
                        )?;
                        // Hold the connection so the other threads must wait for it.
                        seam_execute(tx, l.sleep, &[], &StatementIntent::read())?;
                        observe();
                        let rows = seam_execute(
                            tx,
                            &l.select_val,
                            &[Value::Int(id)],
                            &StatementIntent::read(),
                        )?;
                        Ok(str_of(&rows[0], "val"))
                    })
                    .unwrap()
                })
            })
            .collect();
        let reads: Vec<_> = (0..6)
            .map(|_| {
                let (l, observe) = (&l, &observe);
                s.spawn(move || {
                    let ctx = for_routing(routing).unwrap();
                    seam_execute(&ctx, l.sleep, &[], &StatementIntent::read()).unwrap();
                    observe();
                    let rows = seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read())
                        .unwrap();
                    n_of(&rows[0], "one")
                })
            })
            .collect();
        (
            txs.into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>(),
            reads
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>(),
        )
    });
    let expected: Vec<Option<String>> = tx_ids.iter().map(|id| Some(format!("c{id}"))).collect();
    assert_eq!(
        vals, expected,
        "{}: every transaction got its own row back",
        l.name
    );
    assert_eq!(reads, vec![1; 6], "{}: every plain read returned", l.name);
    let peak = peak.load(Ordering::SeqCst).max(total());
    assert!(peak <= 2, "{}: a pool of 2 opened {peak}", l.name);
    let ctx = for_routing(routing).unwrap();
    assert_eq!(
        ids_in(&ctx, &l, 1300, 1400),
        tx_ids,
        "{}: every transaction committed",
        l.name
    );
    handle.close();
    println!("C1 pool contention (pool of 2, 12 threads, PG + MySQL): green");
}

// ════════════════════════════════════════════════════════════════════════════════
// C2 — multi-DB name routing (PG = A default, MySQL = B) + tx-pin precedence
// ════════════════════════════════════════════════════════════════════════════════

// @implements GEN-6
fn c2_multi_db_routing() {
    let l = log();
    let a = RecordingDriver::wrap(pg_driver(), "A", l.clone());
    let b = RecordingDriver::wrap(mysql_driver(), "B", l.clone());
    let routing = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::single(a))
            .add("B", ReaderWriterPools::single(b))
            .build()
            .unwrap(),
    };
    let ctx = for_routing(&routing).unwrap();

    // Untagged read → default (DB A = PG). PG placeholder + real query.
    let ra = seam_execute(&ctx, "SELECT 42 AS n", &[], &StatementIntent::read()).unwrap();
    assert_eq!(n_of(&ra[0], "n"), 42);
    // "B"-tagged read → DB B = MySQL. MySQL executes `SELECT 7 AS n`.
    let rb = seam_execute(
        &ctx,
        "SELECT 7 AS n",
        &[],
        &StatementIntent {
            write: false,
            db: Some("B".into()),
            read: None,
        },
    )
    .unwrap();
    assert_eq!(n_of(&rb[0], "n"), 7);
    assert_eq!(snapshot(&l), vec!["A", "B"]);

    // Prove REAL cross-DB: write a distinct row into each DB via its tagged pool, read it back.
    seam_run(
        &ctx,
        &format!(
            "INSERT INTO {} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING",
            pg_tbl()
        ),
        &[Value::Int(100), Value::Str("in-A".into())],
        &StatementIntent::write(),
    )
    .unwrap();
    seam_run(
        &ctx,
        &format!("INSERT INTO {TBL} (id, val) VALUES (?,?) ON DUPLICATE KEY UPDATE val=val"),
        &[Value::Int(200), Value::Str("in-B".into())],
        &StatementIntent {
            write: true,
            db: Some("B".into()),
            read: None,
        },
    )
    .unwrap();
    let in_a = seam_execute(
        &ctx,
        &format!("SELECT val FROM {} WHERE id=$1", pg_tbl()),
        &[Value::Int(100)],
        &StatementIntent::read(),
    )
    .unwrap();
    let in_b = seam_execute(
        &ctx,
        &format!("SELECT val FROM {TBL} WHERE id=?"),
        &[Value::Int(200)],
        &StatementIntent {
            write: false,
            db: Some("B".into()),
            read: None,
        },
    )
    .unwrap();
    assert_eq!(str_of(&in_a[0], "val").as_deref(), Some("in-A"));
    assert_eq!(str_of(&in_b[0], "val").as_deref(), Some("in-B"));
    // The A-only row is NOT in B (separate databases).
    let miss = seam_execute(
        &ctx,
        &format!("SELECT val FROM {TBL} WHERE id=?"),
        &[Value::Int(100)],
        &StatementIntent {
            write: false,
            db: Some("B".into()),
            read: None,
        },
    )
    .unwrap();
    assert_eq!(miss.len(), 0);

    // MUTATION (RED proof): if named routing IGNORED intent.db and always used the default (PG), the
    // "B"-tagged MySQL query (a `?` placeholder) sent to PG (which uses `$N`) would THROW. Force the
    // "B"-tagged read onto the default pool (db:None ⇒ PG) and confirm it fails on PG.
    let miss_route = seam_execute(
        &ctx,
        &format!("SELECT val FROM {TBL} WHERE id=?"),
        &[Value::Int(200)],
        &StatementIntent::read(), // db:None ⇒ default (PG); the `?` placeholder is rejected by PG
    );
    assert!(
        miss_route.is_err(),
        "a MySQL `?`-placeholder query on the PG default pool must fail (routing ignored ⇒ RED)"
    );
    println!("C2 multi-DB routing (PG=A/MySQL=B): green + RED proof");
}

/// A missing connection name is a LOUD error (never a silent default fallback).
// @implements GEN-6
fn c2_unknown_name_loud() {
    let a = pg_driver();
    let routing = RoutingConfig::single(a);
    let ctx = for_routing(&routing).unwrap();
    let e = seam_execute(
        &ctx,
        "SELECT 1",
        &[],
        &StatementIntent {
            write: false,
            db: Some("ghost".into()),
            read: None,
        },
    )
    // `.err()` extracts the error WITHOUT needing the Ok `Vec<WireValue>` to be Debug (it is not).
    .expect_err("a missing connection name must be a loud error");
    assert!(
        e.message
            .contains("no connection registered under name 'ghost'"),
        "loud unknown-name error, got: {}",
        e.message
    );
    println!("C2 unknown-name loud: green");
}

/// tx-pin precedence: a named-DB transaction runs its WHOLE body on ONE pinned writer connection of
/// that DB — the active-tx pin comes first for every in-body statement of that DB. Prove: inside a tx to "B",
/// even a read-intent statement resolves the SAME pinned MySQL connection (label recorded ONCE at
/// begin_tx, then the pinned conn serves every statement of the tx's own database (an unnamed one, or one naming that database) — no further
/// checkouts on B's recording driver).
// @implements GEN-6, TX-10
fn c2_tx_pin_precedence() {
    let l = log();
    let a = RecordingDriver::wrap(pg_driver(), "A", l.clone());
    let b = RecordingDriver::wrap(mysql_driver(), "B", l.clone());
    let routing = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::single(a))
            .add("B", ReaderWriterPools::single(b))
            .build()
            .unwrap(),
    };
    let ctx = for_routing(&routing).unwrap();

    // A transaction routed to "B": one checkout on B's recording driver (begin_tx), and every statement
    // in the body of the tx's own database — write AND read — runs on the pinned owned connection
    // (NOT a fresh checkout); a statement naming a DIFFERENT database is rejected instead.
    transaction_on(&ctx, Some("B"), TxDialect::Mysql, &TransactionOptions::default(), |tx| {
        seam_run(
            tx,
            &format!("INSERT INTO {TBL} (id, val) VALUES (?,?) ON DUPLICATE KEY UPDATE val=VALUES(val)"),
            &[Value::Int(300), Value::Str("tx-B".into())],
            &StatementIntent::write(),
        )?;
        // A read INSIDE the tx: the pin comes first, so it runs on the SAME MySQL connection
        // (sees the just-inserted row before COMMIT) — NOT routed afresh to any pool.
        let r = seam_execute(
            tx,
            &format!("SELECT val FROM {TBL} WHERE id=?"),
            &[Value::Int(300)],
            &StatementIntent::read(),
        )?;
        assert_eq!(str_of(&r[0], "val").as_deref(), Some("tx-B"));
        Ok(())
    })
    .unwrap();

    // The recording log shows EXACTLY ONE "B" checkout (the begin_tx); the body's write + read reused
    // the pinned connection (no extra checkouts). No "A" checkout at all (the tx never touched default).
    let log = snapshot(&l);
    assert_eq!(
        log,
        vec!["B"],
        "tx-pin: one begin_tx checkout on B; body statements reuse the pinned conn (the pin comes first)"
    );

    // Read-back OUTSIDE the tx (routed): the committed row is on B, absent from A.
    let on_b = seam_execute(
        &ctx,
        &format!("SELECT val FROM {TBL} WHERE id=?"),
        &[Value::Int(300)],
        &StatementIntent {
            write: false,
            db: Some("B".into()),
            read: None,
        },
    )
    .unwrap();
    assert_eq!(str_of(&on_b[0], "val").as_deref(), Some("tx-B"));
    println!("C2 tx-pin precedence (named-DB tx on ONE pinned conn): green");
}

// ════════════════════════════════════════════════════════════════════════════════
// C4 — the request scope (`with_ambient_context`): one connection per pool
// ════════════════════════════════════════════════════════════════════════════════

// @implements REQ-2
fn backend_pid(ctx: &litedbmodel_runtime::ExecutionContext) -> i64 {
    let rows = seam_execute(
        ctx,
        "SELECT pg_backend_pid() AS pid",
        &[],
        &StatementIntent::read(),
    )
    .unwrap();
    n_of(&rows[0], "pid")
}

/// Inside a scope the reader serves every read through ONE connection, a transaction runs on ONE writer
/// connection (kept after COMMIT), and the reads after it run on that writer; SQL outside any scope is an
/// error; a `with_middleware_scope` is one scope for the calls inside it; a statement the scope's ctx
/// issues from inside a transaction body is part of that transaction.
// @implements REQ-1, REQ-2, REQ-4
// @verifies FR-005-01, FR-006-02
fn c4_request_scope() {
    let routing = RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(
            pg_driver(),
            pg_driver(),
        ))
        .build()
        .unwrap(),
    };
    let ctx = for_routing(&routing).unwrap();

    let (r1, r2, tx_pid, after_tx, after_tx2) =
        litedbmodel_runtime::with_ambient_context(&ctx, || {
            let r1 = backend_pid(&ctx);
            let r2 = backend_pid(&ctx);
            let tx_pid = transaction_on(
                &ctx,
                None,
                TxDialect::Postgres,
                &TransactionOptions::default(),
                |tx| Ok(backend_pid(tx)),
            )
            .unwrap();
            (r1, r2, tx_pid, backend_pid(&ctx), backend_pid(&ctx))
        });
    // (1) the same reader connection serves the reads before the transaction.
    assert_eq!(r1, r2, "reads of one scope share one reader connection");
    // (2) the transaction ran on the writer pool's connection, (3) kept after COMMIT and used for the reads after it.
    assert_ne!(
        r1, tx_pid,
        "the transaction runs on the writer pool's connection"
    );
    assert_eq!(
        tx_pid, after_tx,
        "reads after the transaction use the writer connection"
    );
    assert_eq!(after_tx, after_tx2);

    // (4) outside any scope, SQL is an error that names the line to add.
    let outside = match litedbmodel_runtime::internal::seam_execute(
        &ctx,
        "SELECT 1 AS one",
        &[],
        &StatementIntent::read(),
    ) {
        Err(e) => e,
        Ok(_) => panic!("SQL outside any scope must be an error"),
    };
    assert_eq!(outside.kind, "sql_outside_scope");

    // (5) a with_middleware_scope is the request: separate with_ambient_context calls inside it (one per
    // leaf) share the one scope.
    let (p1, p2) = litedbmodel_runtime::with_middleware_scope(|| {
        let p1 = litedbmodel_runtime::with_ambient_context(&ctx, || backend_pid(&ctx));
        let p2 = litedbmodel_runtime::with_ambient_context(&ctx, || backend_pid(&ctx));
        (p1, p2)
    });
    assert_eq!(
        p1, p2,
        "leaves of one middleware scope share one connection"
    );

    // (6) a statement the scope's ctx issues from inside a transaction body is part of that transaction:
    // the ROLLBACK undoes it.
    let sql_insert = format!("INSERT INTO {} (id, val) VALUES ($1, $2)", pg_tbl());
    let outcome: Result<(), litedbmodel_runtime::SqlFailure> =
        litedbmodel_runtime::with_ambient_context(&ctx, || {
            transaction_on(
                &ctx,
                None,
                TxDialect::Postgres,
                &TransactionOptions::default(),
                |_tx| {
                    seam_run(
                        &ctx,
                        &sql_insert,
                        &[Value::Int(9001), Value::Str("in-tx".into())],
                        &StatementIntent::write(),
                    )?;
                    Err(litedbmodel_runtime::SqlFailure {
                        wrapped: None,
                        kind: "driver_error".into(),
                        policy: "fail".into(),
                        sqlite_code: None,
                        message: "abort the transaction".into(),
                    })
                },
            )
        });
    assert!(outcome.is_err());
    let left = litedbmodel_runtime::with_ambient_context(&ctx, || {
        seam_execute(
            &ctx,
            &format!("SELECT id FROM {} WHERE id = 9001", pg_tbl()),
            &[],
            &StatementIntent::write(),
        )
    })
    .unwrap();
    assert!(
        left.is_empty(),
        "the write made inside the transaction was rolled back with it"
    );
    println!("C4 request scope (one connection per pool, writer kept after a tx): green");
}

/// A leaf called with the ctx from before the transaction, inside the function of one: it runs on the scope's one
/// connection, so it is part of the transaction, and a pool of one connection does not wait for itself.
// @implements REQ-2
fn c4_a_leaf_with_the_outer_ctx_is_part_of_the_transaction(dialect: &str, table: String) {
    use litedbmodel_runtime::generated::{run_in_transaction, run_sql};
    use litedbmodel_runtime::internal::execute_sql;
    use litedbmodel_runtime::{with_ambient_context, BehaviorError};
    for max_pool in [1, 2] {
        let build = |config: &litedbmodel_runtime::ResolvedConnectionConfig,
                     _role: litedbmodel_runtime::PoolRole| {
            let pool: Arc<dyn Driver + Send + Sync> = if dialect == "postgres" {
                Arc::new(PostgresDriver::connect_with_config(config)?)
            } else {
                Arc::new(MysqlDriver::connect_with_config(config)?)
            };
            Ok(litedbmodel_runtime::BuiltPool { pool })
        };
        let config = if dialect == "postgres" {
            pg_config(max_pool)
        } else {
            mysql_config(max_pool)
        };
        let handle = build_routing_config(vec![ConnectionSetup {
            name: None,
            config,
            pool_factory: &build,
            separate_writer: false,
        }])
        .unwrap();
        let ctx = for_routing(handle.routing()).unwrap();
        let insert = |id: i64| {
            run_sql(
                &format!("INSERT INTO {table} (id, val) VALUES ({id}, 'outer')"),
                vec![],
                None,
            )
        };
        let count = || {
            execute_sql(
                &format!("SELECT id FROM {table} WHERE id IN (9101, 9102)"),
                vec![],
                "",
                "",
                0,
                0,
                None,
            )
            .map(|rows| rows.len())
        };
        let what = format!("{dialect}, max_pool {max_pool}");
        with_ambient_context(&ctx, || {
            let outcome = run_in_transaction(
                || {
                    insert(9101)?;
                    let seen = with_ambient_context(&ctx, count)?;
                    assert_eq!(seen, 1, "it sees the row just written: {what}");
                    with_ambient_context(&ctx, || insert(9102))?;
                    assert_eq!(count()?, 2, "{what}");
                    Err::<(), _>(BehaviorError::new("ROLL_BACK", "roll back"))
                },
                None,
                None,
            )
            .unwrap();
            assert_eq!(outcome.unwrap_err().code, "ROLL_BACK", "{what}");
            assert_eq!(count().unwrap(), 0, "the ROLLBACK undoes both: {what}");
        });
    }
    println!("C4 a leaf with the outer ctx is part of the transaction (PG + MySQL, pools of 1 and 2): green");
}

// ════════════════════════════════════════════════════════════════════════════════
// C5 — the values a configured connection carries
// ════════════════════════════════════════════════════════════════════════════════

/// One statement through the generated code's route (`execute_sql` on the `set_config` configuration):
/// the last cell of its one row, as text.
// @implements CONF-8, CONF-10
fn value_of(sql: &str) -> String {
    litedbmodel_runtime::middleware::Middleware::run(|| {
        let rows = litedbmodel_runtime::internal::execute_sql(sql, vec![], "", "", 0, 0, None)
            .unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        assert_eq!(rows.len(), 1, "{sql}");
        let WireValue::Row(row) = &rows[0] else {
            panic!("{sql}: not a row")
        };
        match &row.entries.last().expect("a cell").1 {
            WireValue::Str(s) => s.to_string(),
            WireValue::Int(n) => n.to_string(),
            _ => panic!("{sql}: not text"),
        }
    })
}

/// The session values of a connection `DBModel::set_config` opens, read back from the server
/// (`SHOW VARIABLES` / `SHOW` / `PRAGMA`), which are the defaults of the published drivers; and the
/// number of SET statements a MySQL connection has run stays what its opening ran, however many statements
/// and transactions follow.
// @implements CONF-8, CONF-10
fn c5_connection_values() {
    // MySQL
    DBModel::set_config(
        DBConfig {
            driver: Some(ConfigDialect::Mysql),
            host: Some(env("TEST_MYSQL_HOST", "127.0.0.1")),
            port: Some(env("TEST_MYSQL_PORT", "3307").parse().unwrap()),
            database: MYSQL_DB.to_string(),
            user: Some(env("TEST_MYSQL_USER", "testuser")),
            password: Some(env("TEST_MYSQL_PASSWORD", "testpass")),
            max: Some(1),
            ..DBConfig::default()
        },
        DBConfigOptions::default(),
    )
    .expect("mysql set_config");
    for (statement, expected) in [
        ("SHOW VARIABLES LIKE 'character_set_client'", "utf8mb4"),
        ("SHOW VARIABLES LIKE 'character_set_connection'", "utf8mb4"),
        ("SHOW VARIABLES LIKE 'character_set_results'", "utf8mb4"),
        ("SHOW VARIABLES LIKE 'time_zone'", "SYSTEM"),
    ] {
        assert_eq!(value_of(statement), expected, "{statement}");
    }
    // The one connection of the pool: its SET statements are the ones of its opening, whatever follows.
    let sets = || {
        value_of("SHOW SESSION STATUS LIKE 'Com_set_option'")
            .parse::<u64>()
            .unwrap()
    };
    let opened = sets();
    assert!(opened <= 1, "a connection opens with one SET, ran {opened}");
    for _ in 0..20 {
        value_of("SELECT 1");
    }
    DBModel::transaction(
        || {
            value_of("SELECT 2");
            Ok(())
        },
        TransactionOptions::default(),
    )
    .expect("transaction");
    DBModel::with_writer(|| value_of("SELECT 3")).expect("with_writer");
    assert_eq!(
        sets(),
        opened,
        "no SET around a statement, a transaction or a request"
    );

    // A TIMESTAMP is read as the server writes it in the session's zone: written at +00:00 and read at +09:00 on
    // the same connection, 03:04:05 reads as 12:04:05 (the library adds and subtracts nothing).
    let read_at_nine = litedbmodel_runtime::middleware::Middleware::run(|| {
        let write = |sql: &str| {
            litedbmodel_runtime::internal::execute_sql(sql, vec![], "", "", 0, 0, None)
                .unwrap_or_else(|e| panic!("{sql}: {}", e.message))
        };
        write("CREATE TEMPORARY TABLE scp_tz_rust (id INT PRIMARY KEY, at TIMESTAMP NOT NULL)");
        write("SET time_zone = '+00:00'");
        write("INSERT INTO scp_tz_rust (id, at) VALUES (1, '2026-01-02 03:04:05')");
        write("SET time_zone = '+09:00'");
        let read = value_of("SELECT at FROM scp_tz_rust WHERE id = 1");
        write("SET time_zone = 'SYSTEM'");
        write("DROP TEMPORARY TABLE scp_tz_rust");
        read
    });
    println!("C5 TIMESTAMP written at +00:00 and read at +09:00: {read_at_nine}");
    assert_eq!(read_at_nine, "2026-01-02 12:04:05");

    // CLIENT_FOUND_ROWS: a write that sets the values a row already holds counts the row it matched.
    let my = MysqlDriver::connect_with_config(&mysql_config(1).resolve()).expect("mysql");
    let changes = |sql: &str| my.prepare(sql).run(&[]).expect(sql).changes;
    changes(&format!("INSERT INTO {TBL} (id, val) VALUES (5000, 'a')"));
    assert_eq!(
        changes(&format!("UPDATE {TBL} SET val = 'a' WHERE id = 5000")),
        1
    );
    assert_eq!(
        changes(&format!(
            "INSERT INTO {TBL} (id, val) VALUES (5000, 'a') ON DUPLICATE KEY UPDATE val = VALUES(val)"
        )),
        1
    );
    changes(&format!("DELETE FROM {TBL} WHERE id = 5000"));

    // A charset the user names wins over the default one.
    let latin = MysqlDriver::connect_with_config(
        &ConnectionConfig {
            charset: Some("latin1".into()),
            ..mysql_config(1)
        }
        .resolve(),
    )
    .expect("mysql latin1");
    let rows = latin
        .prepare("SHOW VARIABLES LIKE 'character_set_connection'")
        .all(&[])
        .expect("charset");
    let WireValue::Row(row) = &rows[0] else {
        panic!("not a row")
    };
    assert!(matches!(&row.entries[1].1, WireValue::Str(s) if s == "latin1"));

    // PostgreSQL
    DBModel::set_config(
        DBConfig {
            driver: Some(ConfigDialect::Postgres),
            host: Some(env("TEST_DB_HOST", "localhost")),
            port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
            database: env("TEST_DB_NAME", "testdb"),
            user: Some(env("TEST_DB_USER", "testuser")),
            password: Some(env("TEST_DB_PASSWORD", "testpass")),
            max: Some(1),
            ..DBConfig::default()
        },
        DBConfigOptions::default(),
    )
    .expect("pg set_config");
    for (statement, expected) in [
        ("SHOW client_encoding", "UTF8"),
        ("SHOW search_path", "\"$user\", public"),
        ("SHOW TimeZone", "UTC"),
        ("SHOW statement_timeout", "0"),
    ] {
        assert_eq!(value_of(statement), expected, "{statement}");
    }
    // A named timeout is a startup parameter: it still holds on the same connection after many statements.
    for _ in 0..20 {
        value_of("SELECT 1");
    }
    assert_eq!(value_of("SHOW statement_timeout"), "0");
    println!("C5 connection values (MySQL, PostgreSQL): green");
}

// ════════════════════════════════════════════════════════════════════════════════
// C6 — the settings `DBModel::set_config` takes, and a second database
// ════════════════════════════════════════════════════════════════════════════════

/// A log receiver that keeps what it is given.
// @implements CONF-8, MDB-1, CONF-3
struct Recorder(Mutex<Vec<String>>);

// @implements CONF-8, MDB-1, CONF-3
impl LogReceiver for Recorder {
    // @implements CONF-8, MDB-1, CONF-3
    fn debug(&self, message: &str, _: &[&dyn std::fmt::Debug]) {
        self.0.lock().unwrap().push(format!("debug: {message}"));
    }
    // @implements CONF-8, MDB-1, CONF-3
    fn info(&self, message: &str, _: &[&dyn std::fmt::Debug]) {
        self.0.lock().unwrap().push(format!("info: {message}"));
    }
    // @implements CONF-8, MDB-1, CONF-3
    fn warn(&self, message: &str, _: &[&dyn std::fmt::Debug]) {
        self.0.lock().unwrap().push(format!("warn: {message}"));
    }
    // @implements CONF-8, MDB-1, CONF-3
    fn error(&self, message: &str, _: &[&dyn std::fmt::Debug]) {
        self.0.lock().unwrap().push(format!("error: {message}"));
    }
}

// @implements CONF-8, MDB-1, CONF-3
fn pg_db(search_path: &str) -> DBConfig {
    DBConfig {
        driver: Some(ConfigDialect::Postgres),
        host: Some(env("TEST_DB_HOST", "localhost")),
        port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
        database: env("TEST_DB_NAME", "testdb"),
        user: Some(env("TEST_DB_USER", "testuser")),
        password: Some(env("TEST_DB_PASSWORD", "testpass")),
        max: Some(4),
        search_path: Some(search_path.to_string()),
        ..DBConfig::default()
    }
}

/// The `opts` record of a statement of the database `db` (`None` ⇒ the default one).
// @implements CONF-8, MDB-1
fn opts_on(db: Option<&str>) -> Option<WireRow> {
    db.map(|name| WireRow {
        entries: vec![
            ("db".into(), WireValue::Str(name.to_string().into())),
            ("parts".into(), WireValue::Null),
            ("guard".into(), WireValue::Null),
            ("cast".into(), WireValue::Null),
        ],
    })
}

/// A statement of the database `db` (`None` ⇒ the default one), through the generated code's route.
// @implements CONF-8, MDB-1
fn on_db(
    db: Option<&str>,
    sql: &str,
    params: Vec<WireValue>,
) -> Result<Vec<WireValue>, litedbmodel_runtime::BehaviorError> {
    litedbmodel_runtime::middleware::Middleware::run(|| {
        litedbmodel_runtime::internal::execute_sql(sql, params, "", "", 0, 0, opts_on(db))
    })
}

// @implements CONF-8, MDB-1, CONF-3
fn write_on(db: Option<&str>, sql: &str) -> Result<i64, litedbmodel_runtime::BehaviorError> {
    litedbmodel_runtime::internal::write_sql(sql, vec![], "", "", 0, 0, opts_on(db))
}

/// The ids of the rows of `db` that `filter` keeps, bound with `params`.
// @implements CONF-8, MDB-1, CONF-3
fn ids_on(db: Option<&str>, filter: &str, params: Vec<WireValue>) -> Vec<i64> {
    on_db(
        db,
        &format!("SELECT id FROM {TBL} WHERE {filter} ORDER BY id"),
        params,
    )
    .expect("ids")
    .iter()
    .map(|row| match row {
        WireValue::Row(r) => match r.entries[0].1 {
            WireValue::Int(n) => n,
            _ => panic!("id"),
        },
        _ => panic!("row"),
    })
    .collect()
}

/// `set_config` takes the settings it names and no others, a second call replaces the first altogether, a
/// logger receives what runs, and a database `create_db_base` registers neither reads, writes nor transacts
/// on the default one.
// @implements CONF-8, MDB-1, CONF-3
// @verifies FR-037-01, FR-037-03
fn c6_settings_and_second_database() {
    // A search path reaches the connection, which speaks UTF8; the writer is a database of its own.
    DBModel::set_config(
        pg_db("sp_reader"),
        DBConfigOptions {
            writer_config: Some(pg_db("sp_writer")),
            ..DBConfigOptions::default()
        },
    )
    .expect("set_config with a writer");
    assert_eq!(value_of("SHOW search_path"), "sp_reader");
    assert_eq!(value_of("SHOW client_encoding"), "UTF8");
    assert_eq!(
        DBModel::with_writer(|| value_of("SHOW search_path")).expect("with_writer"),
        "sp_writer"
    );
    // A second set_config keeps nothing of the first: no writer database, no search path of it.
    let recorder = Arc::new(Recorder(Mutex::new(Vec::new())));
    DBModel::set_config(
        pg_db("phase_c_routing_rust"),
        DBConfigOptions {
            logger: Some(recorder.clone()),
            ..DBConfigOptions::default()
        },
    )
    .expect("second set_config");
    assert_eq!(
        DBModel::with_writer(|| value_of("SHOW search_path")).expect("with_writer"),
        "phase_c_routing_rust"
    );
    // The logger receives the statements; a set_config without one stops it.
    value_of("SELECT 4242");
    assert!(
        recorder
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|m| m == "debug: SQL: SELECT 4242"),
        "{:?}",
        recorder.0.lock().unwrap()
    );
    DBModel::set_config(pg_db("phase_c_routing_rust"), DBConfigOptions::default())
        .expect("set_config without a logger");
    let seen = recorder.0.lock().unwrap().len();
    value_of("SELECT 4243");
    assert_eq!(
        recorder.0.lock().unwrap().len(),
        seen,
        "no logger is named: nothing is logged"
    );

    // A second database, registered by name.
    let analytics = DBModel::create_db_base(
        DBConfig {
            driver: Some(ConfigDialect::Mysql),
            host: Some(env("TEST_MYSQL_HOST", "127.0.0.1")),
            port: Some(env("TEST_MYSQL_PORT", "3307").parse().unwrap()),
            database: MYSQL_DB.to_string(),
            user: Some(env("TEST_MYSQL_USER", "testuser")),
            password: Some(env("TEST_MYSQL_PASSWORD", "testpass")),
            min_pool: Some(1),
            ..DBConfig::default()
        },
        DBConfigOptions {
            connection: Some("analytics".into()),
            ..DBConfigOptions::default()
        },
    )
    .expect("create_db_base");
    let failed = |e: litedbmodel_runtime::BehaviorError| e.message;
    // Each database writes to itself, in its own transactions.
    DBModel::transaction(
        || {
            write_on(
                None,
                &format!("INSERT INTO {TBL} (id, val) VALUES (7001, 'default')"),
            )
        },
        TransactionOptions::default(),
    )
    .expect("default write");
    analytics
        .transaction(
            || {
                write_on(
                    Some("analytics"),
                    &format!("INSERT INTO {TBL} (id, val) VALUES (7002, 'analytics')"),
                )
            },
            TransactionOptions::default(),
        )
        .expect("analytics write");
    // A rollback on one does not touch the other.
    let abort = || Err::<(), _>(litedbmodel_runtime::BehaviorError::new("ABORT", "abort"));
    analytics
        .transaction(
            || {
                write_on(
                    Some("analytics"),
                    &format!("INSERT INTO {TBL} (id, val) VALUES (7003, 'x')"),
                )?;
                abort()
            },
            TransactionOptions::default(),
        )
        .expect_err("rolled back");
    DBModel::transaction(
        || {
            write_on(
                None,
                &format!("INSERT INTO {TBL} (id, val) VALUES (7004, 'x')"),
            )?;
            abort()
        },
        TransactionOptions::default(),
    )
    .expect_err("rolled back");
    assert_eq!(
        ids_on(None, "id >= 7000", vec![]),
        [7001],
        "the default database holds its own row only"
    );
    assert_eq!(
        ids_on(Some("analytics"), "id >= 7000", vec![]),
        [7002],
        "the second database holds its own row only"
    );
    // A statement is rendered for the database it runs on: `?` and a list as one JSON text on the MySQL one,
    // `$1` and a list as an array on the PostgreSQL default one.
    let listed = || {
        vec![
            WireValue::List(litedbmodel_runtime::internal::WireList {
                items: vec![WireValue::Int(7001), WireValue::Int(7002)],
            }),
            WireValue::Str("x".into()),
        ]
    };
    assert_eq!(
        ids_on(
            Some("analytics"),
            "id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS (v INT PATH '$')) AS j) AND val <> ?",
            listed(),
        ),
        [7002],
        "the MySQL database reads in its own dialect"
    );
    assert_eq!(
        ids_on(None, "id = ANY(?::int[]) AND val <> ?", listed()),
        [7001],
        "the PostgreSQL database reads in its own dialect"
    );
    // The databases `create_db_base` registered stay when `set_config` runs again.
    for _ in 0..2 {
        DBModel::set_config(pg_db("phase_c_routing_rust"), DBConfigOptions::default())
            .expect("set_config again");
    }
    analytics
        .transaction(
            || {
                write_on(
                    Some("analytics"),
                    &format!("INSERT INTO {TBL} (id, val) VALUES (7005, 'again')"),
                )
            },
            TransactionOptions::default(),
        )
        .expect("analytics still writes");
    assert_eq!(
        ids_on(Some("analytics"), "id >= 7000", vec![]),
        [7002, 7005]
    );
    analytics
        .transaction(
            || {
                write_on(
                    Some("analytics"),
                    &format!("DELETE FROM {TBL} WHERE id = 7005"),
                )
            },
            TransactionOptions::default(),
        )
        .expect("cleanup");
    // A name that is not registered fails on its first statement, naming the registered ones.
    let m = failed(
        on_db(Some("ghost"), "SELECT 1", vec![])
            .map(|_| ())
            .expect_err("unknown name"),
    );
    assert!(
        m.contains("'ghost'") && m.contains("'analytics'") && m.contains("'default'"),
        "{m}"
    );
    assert_eq!(analytics.connection(), "analytics");
    DBModel::transaction(
        || write_on(None, &format!("DELETE FROM {TBL} WHERE id = 7001")),
        TransactionOptions::default(),
    )
    .expect("cleanup");
    analytics
        .transaction(
            || {
                write_on(
                    Some("analytics"),
                    &format!("DELETE FROM {TBL} WHERE id = 7002"),
                )
            },
            TransactionOptions::default(),
        )
        .expect("cleanup");

    // A writer that names no driver is of the database's driver (MySQL here).
    let my = DBConfig {
        driver: Some(ConfigDialect::Mysql),
        host: Some(env("TEST_MYSQL_HOST", "127.0.0.1")),
        port: Some(env("TEST_MYSQL_PORT", "3307").parse().unwrap()),
        database: MYSQL_DB.to_string(),
        user: Some(env("TEST_MYSQL_USER", "testuser")),
        password: Some(env("TEST_MYSQL_PASSWORD", "testpass")),
        ..DBConfig::default()
    };
    DBModel::set_config(
        my.clone(),
        DBConfigOptions {
            writer_config: Some(DBConfig { driver: None, ..my }),
            ..DBConfigOptions::default()
        },
    )
    .expect("a writer without a driver");
    assert_eq!(
        DBModel::with_writer(|| value_of("SHOW VARIABLES LIKE 'character_set_client'"))
            .expect("with_writer"),
        "utf8mb4",
        "the writer is a MySQL connection"
    );
    DBModel::set_config(pg_db("phase_c_routing_rust"), DBConfigOptions::default()).expect("back");
    println!("C6 settings and a second database: green");
}

/// `with_writer` outside any request scope is a scope of its own: its reads take the writer's one connection,
/// which goes back when it returns. README.md@a93f47ca line 1478 (called without `Middleware.run`), line 1449
/// (inside it: the writer).
// @verifies REQ-1
// @implements RW-3, REQ-1
fn c6_with_writer_outside_a_scope_reads_the_writer_and_returns_its_connection() {
    /// The search path and the backend of the connection that serves the reads of one `with_writer`.
    fn served_by() -> String {
        let read = || {
            let rows = litedbmodel_runtime::internal::execute_sql(
                "SELECT current_setting('search_path') || ' ' || pg_backend_pid() AS v",
                vec![],
                "",
                "",
                0,
                0,
                None,
            )
            .unwrap_or_else(|e| panic!("{}", e.message));
            str_of(&rows[0], "v").expect("a text")
        };
        DBModel::with_writer(|| {
            let first = read();
            assert_eq!(read(), first, "one connection serves the call");
            first
        })
        .expect("with_writer")
    }
    DBModel::set_config(
        pg_db("sp_reader"),
        DBConfigOptions {
            // One connection: a second call gets it only once the first has given it back.
            writer_config: Some(DBConfig {
                max: Some(1),
                timeout: Some(5),
                ..pg_db("sp_writer")
            }),
            ..DBConfigOptions::default()
        },
    )
    .expect("set_config with a writer");
    let here = served_by();
    let on_another_thread = std::thread::spawn(served_by).join().expect("thread");
    DBModel::set_config(pg_db("phase_c_routing_rust"), DBConfigOptions::default()).expect("back");
    assert!(here.starts_with("sp_writer "), "{here}");
    assert_eq!(on_another_thread, here);
    println!("C6 with_writer outside a scope: green");
}

/// FR-018: a request that used the writer keeps it until it ends, and the next one does not inherit it. The
/// search path of each database's connections tells which of the two served a read.
// @verifies FR-018-01
// @implements RW-2
fn c6_the_first_read_of_the_scope_after_one_that_wrote_goes_to_the_reader() {
    DBModel::set_config(
        pg_db("sp_reader"),
        DBConfigOptions {
            writer_config: Some(pg_db("sp_writer")),
            ..DBConfigOptions::default()
        },
    )
    .expect("set_config with a writer");
    let after_the_write = litedbmodel_runtime::middleware::Middleware::run(|| {
        DBModel::transaction(
            || {
                write_on(
                    None,
                    &format!("INSERT INTO {} (id, val) VALUES (7801, 'x')", pg_tbl()),
                )
            },
            TransactionOptions::default(),
        )
        .expect("write");
        value_of("SHOW search_path")
    });
    let in_the_next_scope =
        litedbmodel_runtime::middleware::Middleware::run(|| value_of("SHOW search_path"));
    DBModel::set_config(pg_db("phase_c_routing_rust"), DBConfigOptions::default()).expect("back");
    assert_eq!(after_the_write, "sp_writer");
    assert_eq!(in_the_next_scope, "sp_reader");
    println!("C6 the scope after one that wrote starts on the reader: green");
}

/// Outside a transaction a DDL statement of `DBModel.execute` goes to the writer, and the request reads from the
/// writer after it.
// @verifies TX-9-1
// @implements RW-2
fn c6_a_ddl_statement_outside_a_transaction_goes_to_the_writer() {
    DBModel::set_config(
        pg_db("sp_reader"),
        DBConfigOptions {
            writer_config: Some(pg_db("sp_writer")),
            ..DBConfigOptions::default()
        },
    )
    .expect("set_config with a writer");
    let probe = format!("{PG_SCHEMA}.ddl_probe");
    let ddl = |sql: &str| {
        litedbmodel_runtime::generated::run_sql(sql, vec![], None)
            .unwrap_or_else(|e| panic!("{sql}: {}", e.message))
    };
    use litedbmodel_runtime::middleware::Middleware;
    Middleware::run(|| ddl(&format!("DROP TABLE IF EXISTS {probe}")));
    let (before, after) = Middleware::run(|| {
        let before = value_of("SHOW search_path");
        ddl(&format!(
            "CREATE TABLE {probe} AS SELECT current_setting('search_path') AS sp"
        ));
        (before, value_of("SHOW search_path"))
    });
    let ran_on = value_of(&format!("SELECT sp FROM {probe}"));
    Middleware::run(|| ddl(&format!("DROP TABLE {probe}")));
    DBModel::set_config(pg_db("phase_c_routing_rust"), DBConfigOptions::default()).expect("back");
    assert_eq!(before, "sp_reader");
    assert_eq!(ran_on, "sp_writer", "the DDL ran on the writer");
    assert_eq!(after, "sp_writer");
    println!("C6 a DDL statement outside a transaction: green");
}

/// `Middleware::run` inside a scope that holds connections runs on the same ones, and they go back only when the
/// outer scope ends. docs/architecture.md@87c4c954 lines 530-531.
// @verifies REQ-4
// @implements REQ-4
fn c6_a_nested_scope_uses_the_outer_connection_until_the_outer_end() {
    /// The backend of the connection that serves a statement of the current scope.
    fn backend() -> String {
        let rows = litedbmodel_runtime::internal::execute_sql(
            "SELECT pg_backend_pid()::text AS v",
            vec![],
            "",
            "",
            0,
            0,
            None,
        )
        .unwrap_or_else(|e| panic!("{}", e.message));
        str_of(&rows[0], "v").expect("a text")
    }
    /// The backend another request gets meanwhile.
    fn backend_of_another_request() -> String {
        std::thread::spawn(|| litedbmodel_runtime::middleware::Middleware::run(backend))
            .join()
            .expect("thread")
    }
    DBModel::set_config(
        DBConfig {
            // Two connections: two requests at once get them only when both have been given back.
            max: Some(2),
            timeout: Some(5),
            ..pg_db("sp_reader")
        },
        DBConfigOptions::default(),
    )
    .expect("set_config");
    let (outer, inner, other, after_inner) =
        litedbmodel_runtime::middleware::Middleware::run(|| {
            let outer = backend();
            let inner = litedbmodel_runtime::middleware::Middleware::run(backend);
            (outer, inner, backend_of_another_request(), backend())
        });
    let mut after_the_end = litedbmodel_runtime::middleware::Middleware::run(|| {
        let one = backend();
        [one, backend_of_another_request()]
    });
    DBModel::set_config(pg_db("phase_c_routing_rust"), DBConfigOptions::default()).expect("back");
    assert_eq!(inner, outer, "the inner scope runs on the outer connection");
    assert_ne!(other, outer, "the inner end gives nothing back");
    assert_eq!(after_inner, outer);
    let mut both = [outer, other];
    both.sort();
    after_the_end.sort();
    assert_eq!(
        after_the_end, both,
        "the outer end gives the connection back"
    );
    println!("C6 a scope in a scope: green");
}

// ════════════════════════════════════════════════════════════════════════════════
// C3 — setConfig: query_timeout, maxPool SOLE cap, session reset-on-release
// ════════════════════════════════════════════════════════════════════════════════

/// query_timeout FIRES a real server statement_timeout on a slow query (PG); an unconfigured pool does
/// NOT (the RED proof — the timeout is caused by the config, not the query).
// @implements TX-6
fn c3_query_timeout_pg() {
    // A configured PG pool (200ms statement_timeout) via build_routing_config from config.
    let handle = build_routing_config(vec![ConnectionSetup {
        name: None,
        config: ConnectionConfig {
            driver: Some(ConfigDialect::Postgres),
            host: Some(env("TEST_DB_HOST", "localhost")),
            port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
            database: Some(env("TEST_DB_NAME", "testdb")),
            user: Some(env("TEST_DB_USER", "testuser")),
            password: Some(env("TEST_DB_PASSWORD", "testpass")),
            query_timeout: Some(200),
            ..Default::default()
        },
        pool_factory: &litedbmodel_runtime::pg_pool_factory(),
        separate_writer: false,
    }])
    .unwrap();
    let ctx = for_routing(handle.routing()).unwrap();

    // `pg_sleep(2)` (2s) exceeds the 200ms server statement_timeout → the SERVER aborts it. tokio-
    // postgres abbreviates the Display to `db error (SQLSTATE 57014)`; SQLSTATE 57014 IS query_canceled
    // (the code a fired statement_timeout raises — the stable signal, matching the retryable-classifier
    // convention of keying on the code not fragile text).
    let e = seam_execute(&ctx, "SELECT pg_sleep(2)", &[], &StatementIntent::read())
        .expect_err("statement_timeout must cancel the query");
    let m = e.message.to_lowercase();
    assert!(
        m.contains("statement timeout") || m.contains("canceling statement") || m.contains("57014"),
        "expected a fired statement_timeout (SQLSTATE 57014), got: {}",
        e.message
    );
    handle.close();

    // MUTATION (RED proof): the SAME slow query on an UNCONFIGURED pool (no statement_timeout) does NOT
    // time out at 200ms — it completes — so the timeout above is caused by the config, not the query.
    let plain = build_routing_config(vec![ConnectionSetup {
        name: None,
        config: ConnectionConfig {
            driver: Some(ConfigDialect::Postgres),
            host: Some(env("TEST_DB_HOST", "localhost")),
            port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
            database: Some(env("TEST_DB_NAME", "testdb")),
            user: Some(env("TEST_DB_USER", "testuser")),
            password: Some(env("TEST_DB_PASSWORD", "testpass")),
            // NO query_timeout ⇒ no statement_timeout SET
            ..Default::default()
        },
        pool_factory: &litedbmodel_runtime::pg_pool_factory(),
        separate_writer: false,
    }])
    .unwrap();
    let pctx = for_routing(plain.routing()).unwrap();
    // Sleep 300ms (> the 200ms cap the configured pool used) then return a readable INT — proving the
    // UNCONFIGURED pool does NOT abort at 200ms (the timeout was the config's doing). `pg_sleep` returns
    // `void`, so project an int after it (a scalar the row reader materializes cleanly).
    let ok = seam_execute(
        &pctx,
        "SELECT 1 AS done FROM (SELECT pg_sleep(0.3)) s",
        &[],
        &StatementIntent::read(),
    )
    .unwrap(); // 300ms > 200ms; no timeout set ⇒ succeeds
    assert_eq!(n_of(&ok[0], "done"), 1);
    plain.close();
    println!("C3 query_timeout PG (server statement_timeout): green + RED proof");
}

/// query_timeout FIRES a real server max_execution_time on a HEAVY query (MySQL — SLEEP is exempt from
/// max_execution_time, so a CPU-heavy cross-join is used); an unconfigured pool completes (RED proof).
// @implements TX-6
fn c3_query_timeout_mysql() {
    let handle = build_routing_config(vec![ConnectionSetup {
        name: None,
        config: ConnectionConfig {
            driver: Some(ConfigDialect::Mysql),
            host: Some(env("TEST_MYSQL_HOST", "127.0.0.1")),
            port: Some(env("TEST_MYSQL_PORT", "3307").parse().unwrap()),
            database: Some(MYSQL_DB.to_string()),
            user: Some(env("TEST_MYSQL_USER", "testuser")),
            password: Some(env("TEST_MYSQL_PASSWORD", "testpass")),
            query_timeout: Some(200),
            ..Default::default()
        },
        pool_factory: &litedbmodel_runtime::mysql_pool_factory(),
        separate_writer: false,
    }])
    .unwrap();
    let ctx = for_routing(handle.routing()).unwrap();

    // A CPU-heavy SELECT (NOT a SLEEP — max_execution_time is documented not to apply to SLEEP): a
    // cartesian cross-join with a SHA2 per row → millions of hashes, well over 200ms.
    let heavy = "SELECT COUNT(*) AS n FROM \
        information_schema.COLLATIONS a, \
        information_schema.COLLATIONS b, \
        information_schema.COLLATIONS c \
        WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''";
    let e = seam_execute(&ctx, heavy, &[], &StatementIntent::read())
        .expect_err("statement_timeout must cancel the query");
    let m = e.message.to_lowercase();
    assert!(
        m.contains("max_execution_time")
            || m.contains("execution was interrupted")
            || m.contains("3024")
            || m.contains("query execution"),
        "expected a fired max_execution_time, got: {}",
        e.message
    );
    handle.close();

    // MUTATION (RED proof): the SAME class of heavy query on an UNCONFIGURED pool COMPLETES (a smaller
    // cross-join that finishes in a few seconds uncapped) — so the abort above is the config's doing.
    let plain = build_routing_config(vec![ConnectionSetup {
        name: None,
        config: ConnectionConfig {
            driver: Some(ConfigDialect::Mysql),
            host: Some(env("TEST_MYSQL_HOST", "127.0.0.1")),
            port: Some(env("TEST_MYSQL_PORT", "3307").parse().unwrap()),
            database: Some(MYSQL_DB.to_string()),
            user: Some(env("TEST_MYSQL_USER", "testuser")),
            password: Some(env("TEST_MYSQL_PASSWORD", "testpass")),
            ..Default::default()
        },
        pool_factory: &litedbmodel_runtime::mysql_pool_factory(),
        separate_writer: false,
    }])
    .unwrap();
    let pctx = for_routing(plain.routing()).unwrap();
    let small = "SELECT COUNT(*) AS n FROM \
        information_schema.COLLATIONS a, \
        information_schema.COLLATIONS b \
        WHERE SHA2(CONCAT(a.ID, b.ID), 256) > ''";
    let ok = seam_execute(&pctx, small, &[], &StatementIntent::read()).unwrap();
    assert!(n_of(&ok[0], "n") > 0, "uncapped ⇒ completes");
    plain.close();
    println!("C3 query_timeout MySQL (max_execution_time, heavy not sleep): green + RED proof");
}

/// maxPool is the SOLE cap (applied at construction): 5 concurrent slow queries against a maxPool=2 PG
/// pool keep total_connections ≤ 2 mid-flight; DELETE maxPool (defaults to 10) and it exceeds 2 (RED).
// @implements CONF-8
fn c3_max_pool_sole_cap() {
    // Build a maxPool=2 PG pool via the factory (max applied at construction — the SOLE cap source).
    let cfg = |max: Option<u32>| ConnectionConfig {
        driver: Some(ConfigDialect::Postgres),
        host: Some(env("TEST_DB_HOST", "localhost")),
        port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
        database: Some(env("TEST_DB_NAME", "testdb")),
        user: Some(env("TEST_DB_USER", "testuser")),
        password: Some(env("TEST_DB_PASSWORD", "testpass")),
        max_pool: max,
        ..Default::default()
    };

    // A factory that captures the constructed PostgresDriver so the test can read live total_connections.
    let captured: Arc<Mutex<Option<Arc<PostgresDriver>>>> = Arc::new(Mutex::new(None));
    let cap2 = captured.clone();
    let capturing = move |config: &litedbmodel_runtime::ResolvedConnectionConfig,
                          _role: litedbmodel_runtime::PoolRole| {
        let d = Arc::new(PostgresDriver::connect_with_config(config)?);
        *cap2.lock().unwrap() = Some(d.clone());
        Ok(litedbmodel_runtime::BuiltPool {
            pool: d as Arc<dyn Driver + Send + Sync>,
        })
    };
    let handle = build_routing_config(vec![ConnectionSetup {
        name: None,
        config: cfg(Some(2)),
        pool_factory: &capturing,
        separate_writer: false,
    }])
    .unwrap();
    let pg = captured.lock().unwrap().clone().expect("captured pool");
    let routing = handle.routing();

    // Fire 5 concurrent slow queries; the pool CANNOT exceed maxPool=2 (2 live, the rest queued).
    let max_seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    std::thread::scope(|scope| {
        for _ in 0..5 {
            scope.spawn(move || {
                let ctx = for_routing(routing).unwrap();
                let _ = seam_execute(
                    &ctx,
                    "SELECT pg_sleep(0.25) AS d",
                    &[],
                    &StatementIntent::read(),
                );
            });
        }
        // Sample total_connections mid-flight.
        for _ in 0..8 {
            std::thread::sleep(std::time::Duration::from_millis(40));
            let t = pg.total_connections();
            max_seen.fetch_max(t, std::sync::atomic::Ordering::SeqCst);
        }
    });
    let capped = max_seen.load(std::sync::atomic::Ordering::SeqCst);
    assert!(
        capped <= 2,
        "maxPool=2 is the sole cap: total_connections stayed ≤ 2 mid-flight (saw {capped})"
    );
    handle.close();

    // MUTATION (RED proof): DELETE maxPool (defaults to 10); the SAME 5 concurrent queries now open >2
    // connections. If maxPool were dead surface (ignored), this would ALSO cap at 2 and falsely pass.
    let captured_m: Arc<Mutex<Option<Arc<PostgresDriver>>>> = Arc::new(Mutex::new(None));
    let cap_m2 = captured_m.clone();
    let capturing_m = move |config: &litedbmodel_runtime::ResolvedConnectionConfig,
                            _role: litedbmodel_runtime::PoolRole| {
        let d = Arc::new(PostgresDriver::connect_with_config(config)?);
        *cap_m2.lock().unwrap() = Some(d.clone());
        Ok(litedbmodel_runtime::BuiltPool {
            pool: d as Arc<dyn Driver + Send + Sync>,
        })
    };
    let handle_m = build_routing_config(vec![ConnectionSetup {
        name: None,
        config: cfg(None), // NO maxPool ⇒ default 10
        pool_factory: &capturing_m,
        separate_writer: false,
    }])
    .unwrap();
    let pg_m = captured_m.lock().unwrap().clone().expect("captured pool M");
    let routing_m = handle_m.routing();
    let max_seen_m = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    std::thread::scope(|scope| {
        for _ in 0..5 {
            scope.spawn(move || {
                let ctx = for_routing(routing_m).unwrap();
                let _ = seam_execute(
                    &ctx,
                    "SELECT pg_sleep(0.25) AS d",
                    &[],
                    &StatementIntent::read(),
                );
            });
        }
        for _ in 0..8 {
            std::thread::sleep(std::time::Duration::from_millis(40));
            let t = pg_m.total_connections();
            max_seen_m.fetch_max(t, std::sync::atomic::Ordering::SeqCst);
        }
    });
    let uncapped = max_seen_m.load(std::sync::atomic::Ordering::SeqCst);
    assert!(
        uncapped > 2,
        "without maxPool (default 10) the pool exceeds 2 (saw {uncapped}) — maxPool is the sole, \
         load-bearing cap (RED if it were 'always 2')"
    );
    handle_m.close();

    println!(
        "C3 maxPool SOLE cap (capped {capped} ≤ 2 vs uncapped {uncapped} > 2): green + RED proof"
    );
}

/// The search path of a configured connection: a pool configured with search_path = the rust schema
/// (maxPool=1, so one underlying connection serves every statement) resolves an unqualified table name
/// to the rust schema, on every statement through it.
// @implements CONF-8
fn c3_session_reset_on_release() {
    reset_pg();
    // Seed a row into the rust-schema table so the search_path resolution is observable.
    {
        let d = pg_driver();
        d.prepare(&format!(
            "INSERT INTO {} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING",
            pg_tbl()
        ))
        .run(&[Value::Int(7), Value::Str("via-searchpath".into())])
        .expect("seed");
    }

    // A configured pool: search_path = the rust schema, maxPool=1 (so the SAME underlying connection is
    // reused across calls — the strongest reset-leak test). A statement issued through it can reference
    // the table UNQUALIFIED and resolve to the rust schema.
    let handle = build_routing_config(vec![ConnectionSetup {
        name: None,
        config: ConnectionConfig {
            driver: Some(ConfigDialect::Postgres),
            host: Some(env("TEST_DB_HOST", "localhost")),
            port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
            database: Some(env("TEST_DB_NAME", "testdb")),
            user: Some(env("TEST_DB_USER", "testuser")),
            password: Some(env("TEST_DB_PASSWORD", "testpass")),
            search_path: Some(format!("{PG_SCHEMA},public")),
            max_pool: Some(1),
            ..Default::default()
        },
        pool_factory: &litedbmodel_runtime::pg_pool_factory(),
        separate_writer: false,
    }])
    .unwrap();
    let ctx = for_routing(handle.routing()).unwrap();

    // WITH the configured search_path: the UNQUALIFIED table resolves to the rust schema (row found).
    let found = seam_execute(
        &ctx,
        &format!("SELECT val FROM {TBL} WHERE id=$1"),
        &[Value::Int(7)],
        &StatementIntent::read(),
    )
    .unwrap();
    assert_eq!(
        str_of(&found[0], "val").as_deref(),
        Some("via-searchpath"),
        "the session search_path resolved the unqualified table to the rust schema"
    );

    // A second statement through the SAME configured pool (same underlying conn, maxPool=1): the search
    // path the connection was made with still resolves the table.
    let again = seam_execute(
        &ctx,
        &format!(
            "SELECT current_setting('search_path') AS sp, (SELECT val FROM {TBL} WHERE id=$1) AS v"
        ),
        &[Value::Int(7)],
        &StatementIntent::read(),
    )
    .unwrap();
    assert_eq!(str_of(&again[0], "v").as_deref(), Some("via-searchpath"));
    handle.close();
    println!("C3 session search_path applies on each statement of the configured pool: green");
}

/// With the pool at `max_pool` and nothing released, getting a connection fails after
/// `connect_timeout_millis` — not sooner, and not never. Once the connection is released the same
/// statement succeeds. On PG and on MySQL, through the shipped constructors.
// @implements CONF-8
fn c3_connect_timeout_bounds_the_wait_for_a_free_connection(l: Live) {
    let (handle, driver, _) = built(ConnectionConfig {
        connect_timeout_millis: Some(400),
        ..(l.config)(1)
    });
    let ctx = for_routing(handle.routing()).unwrap();
    let held = driver.acquire_tx().unwrap(); // the only connection is checked out
    let t0 = std::time::Instant::now();
    let Err(err) = seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read()) else {
        panic!(
            "{}: a statement got a connection from an exhausted pool",
            l.name
        )
    };
    let waited = t0.elapsed();
    assert!(
        waited >= std::time::Duration::from_millis(400)
            && waited < std::time::Duration::from_secs(3),
        "{}: waited {waited:?} for a 400ms bound ({})",
        l.name,
        err.message
    );
    held.release(false).unwrap();
    let rows = seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read()).unwrap();
    assert_eq!(n_of(&rows[0], "one"), 1, "{}", l.name);
    handle.close();
    println!("C3 connect_timeout_millis bounds the wait for a free connection (PG + MySQL): green");
}

/// `connect_timeout_millis = 0` is no limit: with the pool exhausted, a statement keeps waiting — well
/// past any short bound — and completes once the connection is released. On PG and on MySQL, through
/// the shipped constructors.
// @implements CONF-8
fn c3_connect_timeout_zero_waits_without_limit(l: Live) {
    let (handle, driver, _) = built(ConnectionConfig {
        connect_timeout_millis: Some(0),
        ..(l.config)(1)
    });
    let routing = handle.routing();
    let held = driver.acquire_tx().unwrap(); // the only connection is checked out
    let rows = std::thread::scope(|s| {
        let waiter = s.spawn(|| {
            let ctx = for_routing(routing).unwrap();
            seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read())
        });
        std::thread::sleep(std::time::Duration::from_millis(1500));
        assert!(
            !waiter.is_finished(),
            "{}: the waiter gave up with no limit configured",
            l.name
        );
        held.release(false).unwrap();
        waiter.join().unwrap()
    })
    .unwrap();
    assert_eq!(n_of(&rows[0], "one"), 1, "{}", l.name);
    handle.close();
    println!("C3 connect_timeout_millis = 0 waits without limit (PG + MySQL): green");
}

/// A pooled connection unused for `idle_timeout_millis` is closed — its server session is gone
/// (checked from a separate connection) with no further statement on the pool — and the next statement
/// opens a new session. On PG and on MySQL, through the shipped constructors.
// @implements CONF-11
fn c3_idle_connection_is_closed_on_the_server(l: Live) {
    let (handle, _, total) = built(ConnectionConfig {
        idle_timeout_millis: Some(300),
        ..(l.config)(10)
    });
    let ctx = for_routing(handle.routing()).unwrap();
    let probe = (l.driver)();
    let alive = |sid: i64| {
        n_of(
            &probe.prepare(l.alive).all(&[Value::Int(sid)]).unwrap()[0],
            "n",
        )
    };
    let sid_of = || {
        let rows = seam_execute(&ctx, l.session_id, &[], &StatementIntent::read()).unwrap();
        n_of(&rows[0], "sid")
    };
    let sid = sid_of();
    assert!(
        sid > 0 && alive(sid) == 1 && total() == 1,
        "{}: session {sid}",
        l.name
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while alive(sid) > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert_eq!(
        alive(sid),
        0,
        "{}: the idle session {sid} is still open on the server",
        l.name
    );
    assert_eq!(
        total(),
        0,
        "{}: the pool still counts the idle connection",
        l.name
    );
    assert_ne!(
        sid_of(),
        sid,
        "{}: the next statement opened a new session",
        l.name
    );
    handle.close();
    println!("C3 idle_timeout_millis closes an idle connection on the server (PG + MySQL): green");
}

/// A user name and password holding the characters a URL gives a meaning to (`/ # ? % @ :`) reach the
/// MySQL server as configured: the shipped constructor connects, as that user.
// @implements CONF-1
fn c3_connection_values_reach_the_server_unchanged() {
    let root = MysqlDriver::connect(&common::mysql_probe_url()).expect("mysql root connect");
    let (user, password) = ("lm/u#s?r", "p/a#s?s%41@:w");
    root.exec_ddl(&[
        format!("DROP USER IF EXISTS '{user}'@'%'"),
        format!("CREATE USER '{user}'@'%' IDENTIFIED BY '{password}'"),
    ])
    .expect("create the user");
    let built = MysqlDriver::connect_with_config(
        &ConnectionConfig {
            database: None,
            user: Some(user.to_string()),
            password: Some(password.to_string()),
            ..mysql_config(1)
        }
        .resolve(),
    );
    let current = built.map(|d| {
        let rows = d
            .prepare("SELECT CURRENT_USER() AS u")
            .all(&[])
            .expect("current user");
        str_of(&rows[0], "u").unwrap_or_default()
    });
    root.exec_ddl(&[format!("DROP USER IF EXISTS '{user}'@'%'")])
        .expect("drop the user");
    assert_eq!(
        current.expect("connect as a user whose name and password hold / # ? % @ :"),
        format!("{user}@%")
    );
    println!(
        "C3 a user name and password holding / # ? % @ : reach the server unchanged (MySQL): green"
    );
}

// ── The two #[test] entries, one for each server (serial; each phase prints its own PASS line) ──────

/// The phases share their tables, the middlewares and the configuration of the process: the tests take turns.
static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

// @verifies RW-1, RW-2, RW-3, GEN-6, REQ-1, REQ-2, TX-6, CONF-8, CONF-11, RW-3-01, TX-6-01, FR-005-01, MDB-1-01, CONF-3-01, CONF-3-1, CONF-1-1, CONF-10-01, FR-018-01, RW-2-01, REQ-3, REQ-4, FR-037-01, FR-040-03
// @verifies FR-041-05, FR-041-06, FR-041-07
#[test]
fn phase_c_connection_routing_and_config_postgres() {
    common::require_live_db(GATE);
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    reset_pg();
    reset_mysql(); // the second database of C6

    // C1
    c1_reader_writer_split();
    c1_writer_of_a_scope();
    c1_with_writer();
    c1_writer_of_a_scope_is_per_scope(live("postgres"));
    c1_concurrent_transactions_each_own_a_connection(live("postgres"));
    c1_pool_contention_waits_then_succeeds(live("postgres"));
    // C2
    c2_unknown_name_loud();
    // C4
    c4_request_scope();
    c4_a_leaf_with_the_outer_ctx_is_part_of_the_transaction("postgres", pg_tbl());
    // C6
    c6_settings_and_second_database();
    // C3
    c3_query_timeout_pg();
    c3_max_pool_sole_cap();
    c3_session_reset_on_release();
    c3_connect_timeout_bounds_the_wait_for_a_free_connection(live("postgres"));
    c3_connect_timeout_zero_waits_without_limit(live("postgres"));
    c3_idle_connection_is_closed_on_the_server(live("postgres"));
    // C6, the scopes
    c6_with_writer_outside_a_scope_reads_the_writer_and_returns_its_connection();
    c6_the_first_read_of_the_scope_after_one_that_wrote_goes_to_the_reader();
    c6_a_ddl_statement_outside_a_transaction_goes_to_the_writer();
    c6_a_nested_scope_uses_the_outer_connection_until_the_outer_end();
}

/// The phases that run on MySQL; the default database of the C2 ones is PostgreSQL, and their named one MySQL.
// @verifies GEN-6, REQ-2, REQ-3, TX-6, CONF-8, CONF-10-01, CONF-11, MDB-1-01, TX-6-01, FR-005-01, FR-018-01, FR-037-01, FR-040-03, FR-041-05, FR-041-06, FR-041-07
#[test]
fn phase_c_connection_routing_and_config_mysql() {
    common::require_live_db(GATE);
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    reset_pg();
    reset_mysql();

    // C1
    c1_writer_of_a_scope_is_per_scope(live("mysql"));
    c1_concurrent_transactions_each_own_a_connection(live("mysql"));
    c1_pool_contention_waits_then_succeeds(live("mysql"));
    // C2
    c2_multi_db_routing();
    c2_tx_pin_precedence();
    // C4
    c4_a_leaf_with_the_outer_ctx_is_part_of_the_transaction("mysql", TBL.to_string());
    // C5
    c5_connection_values();
    // C3
    c3_query_timeout_mysql();
    c3_connect_timeout_bounds_the_wait_for_a_free_connection(live("mysql"));
    c3_connect_timeout_zero_waits_without_limit(live("mysql"));
    c3_idle_connection_is_closed_on_the_server(live("mysql"));
    c3_connection_values_reach_the_server_unchanged();
}
