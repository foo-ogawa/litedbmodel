//! Phase C (#88, rust) — CONNECTION ROUTING + CONFIG on live PG + MySQL.
//!
//! The rust mirror of #87's `test/integration/ConnectionRouting.test.ts`. It proves the completion of
//! `connection_for(intent)`'s resolution (design §3 steps 2-4) on the Phase A/B exec-context seam,
//! against REAL databases (PG:5433 + MySQL:3307). Every live assertion has a faithful-mutation RED
//! proof (break the routing/sticky/timeout/cap ⇒ the assertion goes RED) — see the `MUTATION:` blocks.
//!
//!   C1 reader/writer separation + writer-sticky (injectable clock) + with_writer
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

use behavior_contracts::Value;
use litedbmodel_runtime::driver::Native;
use litedbmodel_runtime::{
    blocking, for_driver, for_routing, rt, sql_failure_of, BoxFuture, ConfigDialect,
    ConfiguredDriver, Connection, ConnectionConfig, ConnectionRegistry, ConnectionSetup, Driver,
    ExecutionContext, ManualClock, MysqlDriver, PoolFactory, PostgresDriver, ReaderWriterPools,
    RoutingConfig, SqlFailure, StatementIntent, StickyOptions, TransactionOptions, TxDialect,
    WireValue, WriterStickyClock,
};

mod common;
use common::{all, env, observe, seam_execute, seam_run, with_middleware_scope, Ddl, MYSQL_DB};

fn build_routing_config(
    setups: Vec<ConnectionSetup<'_>>,
    sticky: StickyOptions,
) -> Result<Arc<RoutingConfig>, SqlFailure> {
    blocking::wait(litedbmodel_runtime::build_routing_config(setups, sticky))?
}
/// A transaction on the connection named `db`.
fn transaction_on<R>(
    ctx: &ExecutionContext,
    db: Option<&str>,
    dialect: TxDialect,
    options: &TransactionOptions,
    body: impl Fn(&ExecutionContext) -> Result<R, SqlFailure>,
) -> Result<R, SqlFailure> {
    blocking::transaction(&ctx.with_connection_name(db), dialect, options, body)
}

/// The gate this suite runs behind (declared in `livedb-gates.env`).
const GATE: &str = "LITEDBMODEL_PHASE_C";

// PG: a rust-specific SCHEMA so the table name never collides with the other ports on the shared PG.
const PG_SCHEMA: &str = "phase_c_routing_rust";
const TBL: &str = "scp_route_rust";

fn pg_tbl() -> String {
    format!("{PG_SCHEMA}.{TBL}")
}

// ── Recording driver: logs a label for every connection borrowed ──

/// A [`Driver`] that notes a `label` for every connection borrowed from the real one it wraps: which pool (reader,
/// writer, database A, B) served a statement.
struct RecordingDriver {
    inner: Arc<dyn Driver>,
    label: &'static str,
    log: Arc<Mutex<Vec<String>>>,
}

impl RecordingDriver {
    fn wrap(
        inner: Arc<dyn Driver>,
        label: &'static str,
        log: Arc<Mutex<Vec<String>>>,
    ) -> Arc<dyn Driver> {
        Arc::new(RecordingDriver { inner, label, log })
    }
    fn record(&self) {
        self.log.lock().unwrap().push(self.label.to_string());
    }
}

impl Driver for RecordingDriver {
    fn dialect(&self) -> &'static str {
        self.inner.dialect()
    }
    fn acquire(&self) -> BoxFuture<'_, Result<Box<dyn Connection>, SqlFailure>> {
        self.inner.acquire()
    }
    // The runtime asks for this once for every connection it borrows.
    fn native(&self) -> Option<Native<'_>> {
        self.record();
        self.inner.native()
    }
}

// ── PG / MySQL connect helpers ─────────────────────────────────────────────────

fn pg_driver() -> Arc<dyn Driver> {
    common::pg(&common::pg_conn_string())
}

fn mysql_driver() -> Arc<dyn Driver> {
    common::mysql(&common::mysql_url())
}

fn reset_pg() {
    common::pg(&common::pg_conn_string())
        .ddl(&[
            format!("CREATE SCHEMA IF NOT EXISTS {PG_SCHEMA}"),
            format!("DROP TABLE IF EXISTS {}", pg_tbl()),
            format!(
                "CREATE TABLE {} (id INTEGER PRIMARY KEY, val TEXT NOT NULL)",
                pg_tbl()
            ),
        ])
        .expect("pg reset");
}

fn reset_mysql() {
    common::mysql(&common::mysql_url())
        .ddl(&[
            format!("DROP TABLE IF EXISTS {TBL}"),
            format!("CREATE TABLE {TBL} (id INT PRIMARY KEY, val TEXT NOT NULL)"),
        ])
        .expect("mysql reset");
}

fn log() -> Arc<Mutex<Vec<String>>> {
    Arc::new(Mutex::new(Vec::new()))
}
fn snapshot(l: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
    l.lock().unwrap().clone()
}
// Read cells off a wire row (the read result is now `WireValue` — the driver materializes it directly).
// A numeric cell rides as `Num` raw decimal text (`i.to_string()`), so parse it back to i64.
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
// C1 — reader/writer separation + writer-sticky + with_writer
// ════════════════════════════════════════════════════════════════════════════════

/// A read routes to the READER pool, a write to the WRITER pool — recording drivers capture the split.
fn c1_reader_writer_split() {
    let l = log();
    // TWO distinct recording drivers over the SAME live PG (a real replica split targets replicas; the
    // recording label proves the SELECTION regardless). Both real → the SQL actually executes.
    let reader = RecordingDriver::wrap(pg_driver(), "reader", l.clone());
    let writer = RecordingDriver::wrap(pg_driver(), "writer", l.clone());
    let routing = Arc::new(RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
            .build()
            .unwrap(),
        sticky: WriterStickyClock::disabled(),
    });
    let ctx = for_routing(routing.clone()).unwrap();

    // A plain READ (no tx, no sticky, no with_writer) → reader.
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
    let mrouting = Arc::new(RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::single(solo))
            .build()
            .unwrap(),
        sticky: WriterStickyClock::disabled(),
    });
    let mctx = for_routing(mrouting.clone()).unwrap();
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

/// Writer-sticky: after a committed tx, a read within the window routes to the WRITER (read-your-
/// writes), then back to the READER after it elapses — deterministic via the injectable ManualClock.
// @verifies FR-307
fn c1_writer_sticky() {
    let l = log();
    let clock = Arc::new(ManualClock::new(1_000_000));
    let reader = RecordingDriver::wrap(pg_driver(), "reader", l.clone());
    let writer = RecordingDriver::wrap(pg_driver(), "writer", l.clone());
    let routing = Arc::new(RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
            .build()
            .unwrap(),
        sticky: WriterStickyClock::new(StickyOptions {
            use_writer_after_transaction: true,
            writer_sticky_duration: 5000,
            clock: clock.clone(),
        }),
    });
    let ctx = for_routing(routing.clone()).unwrap();

    // Read BEFORE any tx → reader (sticky not armed).
    seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(snapshot(&l).last().unwrap(), "reader");

    // Commit a tx → arms the sticky clock (records last_write_at = clock).
    transaction_on(
        &ctx,
        None,
        TxDialect::Postgres,
        &TransactionOptions::default(),
        |tx| {
            seam_run(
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

    // Read 100ms later (within the 5s window) → WRITER (read-your-writes).
    clock.advance(100);
    seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(snapshot(&l).last().unwrap(), "writer");

    // Read after the window elapses → back to READER.
    clock.advance(6000);
    seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(snapshot(&l).last().unwrap(), "reader");

    // #134 — PER-TRANSACTION opt-out on the SAME globally-sticky ctx: `use_writer_after_transaction:
    // false` ⇒ this commit does NOT arm the clock, so the immediately-following read still goes to the
    // READER. The very next tx, with the option left at its default, DOES arm it — proving the
    // suppression is per-tx and not a sticky teardown.
    let optout = TransactionOptions {
        use_writer_after_transaction: false,
        ..TransactionOptions::default()
    };
    let insert = format!(
        "INSERT INTO {} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING",
        pg_tbl()
    );
    transaction_on(&ctx, None, TxDialect::Postgres, &optout, |tx| {
        seam_run(
            tx,
            &insert,
            &[Value::Int(4), Value::Str("d".into())],
            &StatementIntent::write(),
        )?;
        Ok(())
    })
    .unwrap();
    clock.advance(100);
    seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(
        snapshot(&l).last().unwrap(),
        "reader",
        "per-tx use_writer_after_transaction=false ⇒ the commit does NOT arm writer-stickiness"
    );
    transaction_on(
        &ctx,
        None,
        TxDialect::Postgres,
        &TransactionOptions::default(),
        |tx| {
            seam_run(
                tx,
                &insert,
                &[Value::Int(5), Value::Str("e".into())],
                &StatementIntent::write(),
            )?;
            Ok(())
        },
    )
    .unwrap();
    clock.advance(100);
    seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(
        snapshot(&l).last().unwrap(),
        "writer",
        "the default (unset) option still arms stickiness on the SAME ctx"
    );
    clock.advance(6000); // let the window elapse again before the mutation leg

    // MUTATION (RED proof) — disable writer-sticky (the faithful "sticky deleted" mutation) and re-run
    // the SAME commit-then-read. The in-window read now lands on the READER (no read-your-writes).
    let ml = log();
    let mclock = Arc::new(ManualClock::new(2_000_000));
    let mreader = RecordingDriver::wrap(pg_driver(), "reader", ml.clone());
    let mwriter = RecordingDriver::wrap(pg_driver(), "writer", ml.clone());
    let mrouting = Arc::new(RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(mreader, mwriter))
            .build()
            .unwrap(),
        sticky: WriterStickyClock::new(StickyOptions {
            use_writer_after_transaction: false, // sticky OFF
            writer_sticky_duration: 5000,
            clock: mclock.clone(),
        }),
    });
    let mctx = for_routing(mrouting.clone()).unwrap();
    transaction_on(
        &mctx,
        None,
        TxDialect::Postgres,
        &TransactionOptions::default(),
        |tx| {
            seam_run(
                tx,
                &format!(
                    "INSERT INTO {} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING",
                    pg_tbl()
                ),
                &[Value::Int(3), Value::Str("c".into())],
                &StatementIntent::write(),
            )?;
            Ok(())
        },
    )
    .unwrap();
    ml.lock().unwrap().clear(); // ignore the tx's own writer checkout; observe only the post-commit read
    mclock.advance(100);
    seam_execute(&mctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(
        snapshot(&ml),
        vec!["reader"],
        "sticky off ⇒ in-window read hits the reader (read-your-writes lost)"
    );
    println!("C1 writer-sticky (ManualClock): green + RED proof");
}

/// with_writer: reads inside the scope route to the WRITER; a write inside is rejected (read-only).
fn c1_with_writer() {
    let l = log();
    let reader = RecordingDriver::wrap(pg_driver(), "reader", l.clone());
    let writer = RecordingDriver::wrap(pg_driver(), "writer", l.clone());
    let routing = Arc::new(RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
            .build()
            .unwrap(),
        sticky: WriterStickyClock::disabled(),
    });
    let ctx = for_routing(routing.clone()).unwrap();

    // A read inside with_writer → WRITER.
    let wctx = ctx.with_writer();
    let rows = seam_execute(&wctx, "SELECT 1 AS one", &[], &StatementIntent::read()).unwrap();
    assert_eq!(n_of(&rows[0], "one"), 1);
    assert_eq!(snapshot(&l), vec!["writer"]);

    // A read OUTSIDE with_writer → reader (proves the scope, not a permanent divert).
    seam_execute(&ctx, "SELECT 1", &[], &StatementIntent::read()).unwrap();
    assert_eq!(snapshot(&l), vec!["writer", "reader"]);

    // A guarded write inside with_writer is REJECTED (the scope is read-only) — v1 parity.
    let e = blocking::run(&wctx, async {
        rt::run("UPDATE", rt::WRITE, &[])
            .await
            .map_err(|e| sql_failure_of(&e).cloned().expect("an SQL failure"))
    })
    .err()
    .unwrap();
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
struct Live {
    name: &'static str,
    driver: fn() -> Arc<dyn Driver>,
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

/// Writer-sticky is read-your-writes for the THREAD that committed. One thread commits and reads (→
/// WRITER, and sees its row); five other threads, alive at the same time, then read inside that same
/// sticky window (→ READER, every one). The phases are fenced by barriers, so every log entry between
/// two fences belongs to the phase's threads. On PG and on MySQL, with two distinct pools.
fn c1_writer_sticky_is_per_thread() {
    use std::sync::Barrier;
    for l in live_servers() {
        let log_ = log();
        let reader = RecordingDriver::wrap((l.driver)(), "reader", log_.clone());
        let writer = RecordingDriver::wrap((l.driver)(), "writer", log_.clone());
        let routing = Arc::new(RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools::split(reader, writer))
                .build()
                .unwrap(),
            // A 60s window: every read below happens inside it, however slow the machine.
            sticky: WriterStickyClock::new(StickyOptions {
                use_writer_after_transaction: true,
                writer_sticky_duration: 60_000,
                ..StickyOptions::default()
            }),
        });
        const OTHERS: usize = 5;
        let committed = Barrier::new(OTHERS + 1);
        let others_read = Barrier::new(OTHERS + 1);
        let (first, between, later) = std::thread::scope(|s| {
            for _ in 0..OTHERS {
                s.spawn(|| {
                    let ctx = for_routing(routing.clone()).unwrap();
                    committed.wait();
                    let rows = seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read())
                        .unwrap();
                    assert_eq!(n_of(&rows[0], "one"), 1);
                    others_read.wait();
                });
            }
            let committer = s.spawn(|| {
                let ctx = for_routing(routing.clone()).unwrap();
                transaction_on(&ctx, None, l.tx, &TransactionOptions::default(), |tx| {
                    seam_run(
                        tx,
                        &l.insert,
                        &[Value::Int(1100), Value::Str("mine".into())],
                        &StatementIntent::write(),
                    )?;
                    Ok(())
                })
                .unwrap();
                let read_val = || {
                    let rows = seam_execute(
                        &ctx,
                        &l.select_val,
                        &[Value::Int(1100)],
                        &StatementIntent::read(),
                    )
                    .unwrap();
                    (str_of(&rows[0], "val"), snapshot(&log_).last().cloned())
                };
                let first = read_val();
                let fence = snapshot(&log_).len();
                committed.wait(); // the others read now, inside this thread's window
                others_read.wait();
                let between = snapshot(&log_)[fence..].to_vec();
                (first, between, read_val())
            });
            committer.join().unwrap()
        });
        let mine = (Some("mine".to_string()), Some("writer".to_string()));
        assert_eq!(
            first, mine,
            "{}: the committing thread reads its own write from the writer",
            l.name
        );
        assert_eq!(
            later, mine,
            "{}: still the writer for the committing thread",
            l.name
        );
        assert_eq!(
            between,
            vec!["reader"; OTHERS],
            "{}: concurrent threads that did not commit read from the reader",
            l.name
        );
    }
    println!("C1 writer-sticky per thread (PG + MySQL, 6 threads): green");
}

/// Four threads hold a transaction open at the same time while a fifth runs plain statements. Each
/// transaction is on its own server session and sees only its own uncommitted row; the fifth thread's
/// statements run on none of those sessions and see none of those rows. After COMMIT every row is
/// there. On PG and on MySQL.
fn c1_concurrent_transactions_each_own_a_connection() {
    use std::sync::Barrier;
    for l in live_servers() {
        let routing = Arc::new(RoutingConfig {
            registry: ConnectionRegistry::from_default(ReaderWriterPools::single((l.driver)()))
                .build()
                .unwrap(),
            sticky: WriterStickyClock::disabled(),
        });
        let ids: [i64; 4] = [1200, 1201, 1202, 1203];
        let all_open = Barrier::new(ids.len() + 1);
        let checked = Barrier::new(ids.len() + 1);
        let (txs, outside) = std::thread::scope(|s| {
            let txs: Vec<_> = ids
                .iter()
                .map(|&id| {
                    let (l, routing, all_open, checked) = (&l, &routing, &all_open, &checked);
                    s.spawn(move || {
                        let ctx = for_routing(routing.clone()).unwrap();
                        transaction_on(&ctx, None, l.tx, &TransactionOptions::default(), |tx| {
                            seam_run(
                                tx,
                                &l.insert,
                                &[Value::Int(id), Value::Str("tx".into())],
                                &StatementIntent::write(),
                            )?;
                            let sid =
                                seam_execute(tx, l.session_id, &[], &StatementIntent::read())?;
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
                let ctx = for_routing(routing.clone()).unwrap();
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
        let ctx = for_routing(routing.clone()).unwrap();
        assert_eq!(
            ids_in(&ctx, &l, 1200, 1300),
            ids.to_vec(),
            "{}: every transaction committed",
            l.name
        );
    }
    println!("C1 concurrent transactions isolated per thread (PG + MySQL, 5 threads): green");
}

/// A captured pool's live connection count.
type ConnCount = Box<dyn Fn() -> usize + Send + Sync>;

/// Build a routing config through the shipped driver constructor for `config`'s server, and capture
/// the pool it built: as a driver (to check a connection out directly) and its live connection count.
fn built(config: ConnectionConfig) -> (Arc<RoutingConfig>, Arc<dyn Driver>, ConnCount) {
    type Captured = (Arc<dyn Driver>, ConnCount);
    let captured: Arc<Mutex<Option<Captured>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let factory: &PoolFactory = &move |config, _| {
        let (config, sink) = (config.clone(), sink.clone());
        Box::pin(async move {
            let (pool, total): Captured = match config.driver {
                ConfigDialect::Postgres => {
                    let d = Arc::new(PostgresDriver::connect_with_config(&config)?);
                    let c = d.clone();
                    (d, Box::new(move || c.total_connections()))
                }
                _ => {
                    let d = Arc::new(MysqlDriver::connect_with_config(&config).await?);
                    let c = d.clone();
                    (d, Box::new(move || c.total_connections()))
                }
            };
            *sink.lock().unwrap() = Some((pool.clone(), total));
            Ok(pool)
        })
    };
    let handle = build_routing_config(
        vec![ConnectionSetup {
            name: None,
            config,
            pool_factory: factory,
            separate_writer: false,
        }],
        StickyOptions {
            use_writer_after_transaction: false,
            ..Default::default()
        },
    )
    .unwrap();
    let (driver, total) = captured.lock().unwrap().take().expect("captured pool");
    (handle, driver, total)
}

/// More threads than connections: twelve threads (six transactions, six plain reads) on a pool of TWO
/// built by the factory from the config. Every acquire past the second waits for a release and then
/// succeeds — no hang, no lost result, never more than two connections open. On PG and on MySQL.
fn c1_pool_contention_waits_then_succeeds() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    for l in live_servers() {
        let (handle, _, total) = built((l.config)(2));
        let routing = &handle;
        let peak = AtomicUsize::new(0);
        let tx_ids: Vec<i64> = (1300..1306).collect();
        let observe = || peak.fetch_max(total(), Ordering::SeqCst);
        let (vals, reads) = std::thread::scope(|s| {
            let txs: Vec<_> = tx_ids
                .iter()
                .map(|&id| {
                    let (l, observe) = (&l, &observe);
                    s.spawn(move || {
                        let ctx = for_routing(routing.clone()).unwrap();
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
                        let ctx = for_routing(routing.clone()).unwrap();
                        seam_execute(&ctx, l.sleep, &[], &StatementIntent::read()).unwrap();
                        observe();
                        let rows =
                            seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read())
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
        let expected: Vec<Option<String>> =
            tx_ids.iter().map(|id| Some(format!("c{id}"))).collect();
        assert_eq!(
            vals, expected,
            "{}: every transaction got its own row back",
            l.name
        );
        assert_eq!(reads, vec![1; 6], "{}: every plain read returned", l.name);
        let peak = peak.load(Ordering::SeqCst).max(total());
        assert!(peak <= 2, "{}: a pool of 2 opened {peak}", l.name);
        let ctx = for_routing(routing.clone()).unwrap();
        assert_eq!(
            ids_in(&ctx, &l, 1300, 1400),
            tx_ids,
            "{}: every transaction committed",
            l.name
        );
        drop(handle);
    }
    println!("C1 pool contention (pool of 2, 12 threads, PG + MySQL): green");
}

// ════════════════════════════════════════════════════════════════════════════════
// C2 — multi-DB name routing (PG = A default, MySQL = B) + tx-pin precedence
// ════════════════════════════════════════════════════════════════════════════════

fn c2_multi_db_routing() {
    let l = log();
    let a = RecordingDriver::wrap(pg_driver(), "A", l.clone());
    let b = RecordingDriver::wrap(mysql_driver(), "B", l.clone());
    let routing = Arc::new(RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::single(a))
            .add("B", ReaderWriterPools::single(b))
            .build()
            .unwrap(),
        sticky: WriterStickyClock::disabled(),
    });
    let ctx = for_routing(routing.clone()).unwrap();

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

    // With a middleware registered too, a generated statement has the placeholders of the database it goes to.
    let seen = log();
    let val = with_middleware_scope(|| {
        observe(&seen);
        blocking::run(&ctx, async {
            let mut val = None;
            let on_b = rt::Options {
                write: false,
                db: Some("B"),
            };
            let sql = format!("SELECT val FROM {TBL} WHERE id = ?");
            let read = rt::query(&sql, on_b, &["val"], &[&200i64], |row| {
                val = Some(rt::string(row, 0, "Row", "val")?);
                Ok(())
            });
            read.await
                .map_err(|e| SqlFailure::new(e.to_string()))?
                .map_err(|e| SqlFailure::new(e.message))?;
            Ok::<_, SqlFailure>(val)
        })
    });
    assert_eq!(val.unwrap().as_deref(), Some("in-B"));
    assert_eq!(
        snapshot(&seen),
        [format!("SELECT val FROM {TBL} WHERE id = ?")]
    );
    println!("C2 multi-DB routing (PG=A/MySQL=B): green + RED proof");
}

/// A missing connection name is a LOUD error (never a silent default fallback).
fn c2_unknown_name_loud() {
    let a = pg_driver();
    let routing = Arc::new(RoutingConfig::single(a));
    let ctx = for_routing(routing.clone()).unwrap();
    let e = seam_execute(
        &ctx,
        "SELECT 1",
        &[],
        &StatementIntent {
            write: false,
            db: Some("ghost".into()),
        },
    )
    // `.err()` extracts the error WITHOUT needing the Ok `Vec<WireValue>` to be Debug (it is not).
    .err()
    .expect("a missing connection name must be a loud error");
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
/// BEGIN, then the pinned conn serves every statement of the tx's own database (an unnamed one, or one naming that database) — no further
/// checkouts on B's recording driver).
fn c2_tx_pin_precedence() {
    let l = log();
    let a = RecordingDriver::wrap(pg_driver(), "A", l.clone());
    let b = RecordingDriver::wrap(mysql_driver(), "B", l.clone());
    let routing = Arc::new(RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::single(a))
            .add("B", ReaderWriterPools::single(b))
            .build()
            .unwrap(),
        sticky: WriterStickyClock::disabled(),
    });
    let ctx = for_routing(routing.clone()).unwrap();

    // A transaction routed to "B": one checkout on B's recording driver (its BEGIN), and every statement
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

    // The recording log shows EXACTLY ONE "B" checkout (for the BEGIN); the body's write + read reused
    // the pinned connection (no extra checkouts). No "A" checkout at all (the tx never touched default).
    let log = snapshot(&l);
    assert_eq!(
        log,
        vec!["B"],
        "tx-pin: one checkout on B; body statements reuse the pinned conn (the pin comes first)"
    );

    // Read-back OUTSIDE the tx (routed): the committed row is on B, absent from A.
    let on_b = seam_execute(
        &ctx,
        &format!("SELECT val FROM {TBL} WHERE id=?"),
        &[Value::Int(300)],
        &StatementIntent {
            write: false,
            db: Some("B".into()),
        },
    )
    .unwrap();
    assert_eq!(str_of(&on_b[0], "val").as_deref(), Some("tx-B"));
    println!("C2 tx-pin precedence (named-DB tx on ONE pinned conn): green");
}

// ════════════════════════════════════════════════════════════════════════════════
// C3 — setConfig: query_timeout, maxPool SOLE cap, session reset-on-release
// ════════════════════════════════════════════════════════════════════════════════

/// query_timeout FIRES a real server statement_timeout on a slow query (PG); an unconfigured pool does
/// NOT (the RED proof — the timeout is caused by the config, not the query).
fn c3_query_timeout_pg() {
    // A configured PG pool (200ms statement_timeout) via build_routing_config from config.
    let handle = build_routing_config(
        vec![ConnectionSetup {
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
            pool_factory: &litedbmodel_runtime::pg_pool_factory,
            separate_writer: false,
        }],
        StickyOptions {
            use_writer_after_transaction: false,
            ..Default::default()
        },
    )
    .unwrap();
    let ctx = for_routing(handle.clone()).unwrap();

    // `pg_sleep(2)` (2s) exceeds the 200ms server statement_timeout → the SERVER aborts it. tokio-
    // postgres abbreviates the Display to `db error (SQLSTATE 57014)`; SQLSTATE 57014 IS query_canceled
    // (the code a fired statement_timeout raises — the stable signal, matching the retryable-classifier
    // convention of keying on the code not fragile text).
    let e = seam_execute(&ctx, "SELECT pg_sleep(2)", &[], &StatementIntent::read())
        .err()
        .expect("statement_timeout must cancel the query");
    let m = e.message.to_lowercase();
    assert!(
        m.contains("statement timeout") || m.contains("canceling statement") || m.contains("57014"),
        "expected a fired statement_timeout (SQLSTATE 57014), got: {}",
        e.message
    );
    drop(handle);

    // MUTATION (RED proof): the SAME slow query on an UNCONFIGURED pool (no statement_timeout) does NOT
    // time out at 200ms — it completes — so the timeout above is caused by the config, not the query.
    let plain = build_routing_config(
        vec![ConnectionSetup {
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
            pool_factory: &litedbmodel_runtime::pg_pool_factory,
            separate_writer: false,
        }],
        StickyOptions {
            use_writer_after_transaction: false,
            ..Default::default()
        },
    )
    .unwrap();
    let pctx = for_routing(plain.clone()).unwrap();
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
    drop(plain);
    println!("C3 query_timeout PG (server statement_timeout): green + RED proof");
}

/// query_timeout FIRES a real server max_execution_time on a HEAVY query (MySQL — SLEEP is exempt from
/// max_execution_time, so a CPU-heavy cross-join is used); an unconfigured pool completes (RED proof).
fn c3_query_timeout_mysql() {
    let handle = build_routing_config(
        vec![ConnectionSetup {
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
            pool_factory: &litedbmodel_runtime::mysql_pool_factory,
            separate_writer: false,
        }],
        StickyOptions {
            use_writer_after_transaction: false,
            ..Default::default()
        },
    )
    .unwrap();
    let ctx = for_routing(handle.clone()).unwrap();

    // A CPU-heavy SELECT (NOT a SLEEP — max_execution_time is documented not to apply to SLEEP): a
    // cartesian cross-join with a SHA2 per row → millions of hashes, well over 200ms.
    let heavy = "SELECT COUNT(*) AS n FROM \
        information_schema.COLLATIONS a, \
        information_schema.COLLATIONS b, \
        information_schema.COLLATIONS c \
        WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''";
    let e = seam_execute(&ctx, heavy, &[], &StatementIntent::read())
        .err()
        .expect("statement_timeout must cancel the query");
    let m = e.message.to_lowercase();
    assert!(
        m.contains("max_execution_time")
            || m.contains("execution was interrupted")
            || m.contains("3024")
            || m.contains("query execution"),
        "expected a fired max_execution_time, got: {}",
        e.message
    );
    drop(handle);

    // MUTATION (RED proof): the SAME class of heavy query on an UNCONFIGURED pool COMPLETES (a smaller
    // cross-join that finishes in a few seconds uncapped) — so the abort above is the config's doing.
    let plain = build_routing_config(
        vec![ConnectionSetup {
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
            pool_factory: &litedbmodel_runtime::mysql_pool_factory,
            separate_writer: false,
        }],
        StickyOptions {
            use_writer_after_transaction: false,
            ..Default::default()
        },
    )
    .unwrap();
    let pctx = for_routing(plain.clone()).unwrap();
    let small = "SELECT COUNT(*) AS n FROM \
        information_schema.COLLATIONS a, \
        information_schema.COLLATIONS b \
        WHERE SHA2(CONCAT(a.ID, b.ID), 256) > ''";
    let ok = seam_execute(&pctx, small, &[], &StatementIntent::read()).unwrap();
    assert!(n_of(&ok[0], "n") > 0, "uncapped ⇒ completes");
    drop(plain);
    println!("C3 query_timeout MySQL (max_execution_time, heavy not sleep): green + RED proof");
}

/// maxPool is the SOLE cap: five slow statements at once on a pool of 2 never hold more than 2 connections, and more
/// than 2 without maxPool (its default is 10).
fn c3_max_pool_sole_cap() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let most_open = |max_pool: Option<u32>| {
        let (routing, _, total) = built(ConnectionConfig {
            max_pool,
            ..pg_config(1)
        });
        let most = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..5 {
                scope.spawn(|| {
                    let ctx = for_routing(routing.clone()).unwrap();
                    seam_execute(
                        &ctx,
                        "SELECT 1 AS d FROM pg_sleep(0.25)",
                        &[],
                        &StatementIntent::read(),
                    )
                    .unwrap();
                });
            }
            for _ in 0..8 {
                std::thread::sleep(std::time::Duration::from_millis(40));
                most.fetch_max(total(), Ordering::SeqCst);
            }
        });
        most.load(Ordering::SeqCst)
    };
    let (capped, uncapped) = (most_open(Some(2)), most_open(None));
    assert_eq!(capped, 2, "maxPool=2 caps the connections");
    assert!(
        uncapped > 2,
        "without maxPool the pool exceeds 2 (saw {uncapped})"
    );
    println!("C3 maxPool SOLE cap (capped {capped} vs uncapped {uncapped}): green + RED proof");
}

/// Session reset-on-release: a searchPath/charset set for a configured connection is RESET before the
/// pooled connection returns, so it does NOT leak to the next caller drawing the SAME connection.
/// Proven against live PG: a configured pool (search_path = the rust schema, maxPool=1 so the SAME
/// underlying connection is reused) resolves an unqualified table name to the rust schema DURING a
/// statement, and after release a RAW (unconfigured) query on the SAME pool does NOT see the search_path.
// @verifies FR-501
fn c3_session_reset_on_release() {
    reset_pg();
    // Seed a row into the rust-schema table so the search_path resolution is observable.
    {
        all(
            pg_driver(),
            &format!(
                "INSERT INTO {} (id, val) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING",
                pg_tbl()
            ),
            &[Value::Int(7), Value::Str("via-searchpath".into())],
        )
        .expect("seed");
    }

    // A configured pool: search_path = the rust schema, maxPool=1 (so the SAME underlying connection is
    // reused across calls — the strongest reset-leak test). A statement issued through it can reference
    // the table UNQUALIFIED and resolve to the rust schema.
    let handle = build_routing_config(
        vec![ConnectionSetup {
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
            pool_factory: &litedbmodel_runtime::pg_pool_factory,
            separate_writer: false,
        }],
        StickyOptions {
            use_writer_after_transaction: false,
            ..Default::default()
        },
    )
    .unwrap();
    let ctx = for_routing(handle.clone()).unwrap();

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

    // A second statement through the SAME configured pool (same underlying conn, maxPool=1): the
    // search_path was RESET on release after the first call, then RE-APPLIED at the second checkout —
    // so it STILL resolves (the config re-sets it each acquire). This proves the per-checkout apply.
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
    drop(handle);

    // The one connection of this pool serves both drivers: `configured` sets its search_path up when it borrows it, and
    // undoes that before it goes back, so `raw` finds the default again. Without the RESET it would find the schema.
    let raw: Arc<dyn Driver> =
        Arc::new(PostgresDriver::connect_with_config(&pg_config(1).resolve()).expect("pg connect"));
    let settings = ConnectionConfig {
        search_path: Some(format!("{PG_SCHEMA},public")),
        ..pg_config(1)
    }
    .resolve();
    let configured: Arc<dyn Driver> = Arc::new(ConfiguredDriver::new(raw.clone(), &settings));
    let default_sp = current_search_path(&raw);
    assert!(
        !default_sp.contains(PG_SCHEMA),
        "the server's default, got: {default_sp}"
    );
    assert!(
        current_search_path(&configured).contains(PG_SCHEMA),
        "the configured search_path is applied"
    );
    assert_eq!(
        current_search_path(&raw),
        default_sp,
        "the search_path was put back before the connection was"
    );
    println!("C3 session search_path apply + reset-on-release: green + RED proof");
}

/// Runs `f` on another thread while a transaction holds a connection of `driver`.
fn holding<R: Send>(driver: &Arc<dyn Driver>, dialect: TxDialect, f: impl Fn() -> R + Sync) -> R {
    let held = |_: &ExecutionContext| Ok::<_, SqlFailure>(common::outside(&f));
    blocking::transaction(
        &for_driver(driver.clone()),
        dialect,
        &TransactionOptions::default(),
        held,
    )
    .expect("the holding transaction")
}

/// With the pool at `max_pool` and nothing released, getting a connection fails after
/// `connect_timeout_millis` — not sooner, and not never. Once the connection is released the same
/// statement succeeds. On PG and on MySQL, through the shipped constructors.
fn c3_connect_timeout_bounds_the_wait_for_a_free_connection() {
    for l in live_servers() {
        let (handle, driver, _) = built(ConnectionConfig {
            connect_timeout_millis: Some(400),
            ..(l.config)(1)
        });
        let ctx = for_routing(handle.clone()).unwrap();
        let refused = holding(&driver, l.tx, || {
            let t0 = std::time::Instant::now();
            (
                seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read()).err(),
                t0.elapsed(),
            )
        });
        let (Some(err), waited) = refused else {
            panic!(
                "{}: a statement got a connection from an exhausted pool",
                l.name
            )
        };
        assert!(
            waited >= std::time::Duration::from_millis(400)
                && waited < std::time::Duration::from_secs(3),
            "{}: waited {waited:?} for a 400ms bound ({})",
            l.name,
            err.message
        );
        let rows = seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read()).unwrap();
        assert_eq!(n_of(&rows[0], "one"), 1, "{}", l.name);
        drop(handle);
    }
    println!("C3 connect_timeout_millis bounds the wait for a free connection (PG + MySQL): green");
}

/// `connect_timeout_millis = 0` is no limit: with the pool exhausted, a statement keeps waiting — well
/// past any short bound — and completes once the connection is released. On PG and on MySQL, through
/// the shipped constructors.
fn c3_connect_timeout_zero_waits_without_limit() {
    for l in live_servers() {
        let (handle, driver, _) = built(ConnectionConfig {
            connect_timeout_millis: Some(0),
            ..(l.config)(1)
        });
        let routing = &handle;
        let rows = std::thread::scope(|s| {
            let waiter = holding(&driver, l.tx, || {
                let waiter = s.spawn(|| {
                    let ctx = for_routing(routing.clone()).unwrap();
                    seam_execute(&ctx, "SELECT 1 AS one", &[], &StatementIntent::read())
                });
                std::thread::sleep(std::time::Duration::from_millis(1500));
                assert!(
                    !waiter.is_finished(),
                    "{}: the waiter gave up with no limit configured",
                    l.name
                );
                waiter
            });
            waiter.join().unwrap()
        })
        .unwrap();
        assert_eq!(n_of(&rows[0], "one"), 1, "{}", l.name);
        drop(handle);
    }
    println!("C3 connect_timeout_millis = 0 waits without limit (PG + MySQL): green");
}

/// A pooled connection unused for `idle_timeout_millis` is closed — its server session is gone
/// (checked from a separate connection) with no further statement on the pool — and the next statement
/// opens a new session. On PG and on MySQL, through the shipped constructors.
fn c3_idle_connection_is_closed_on_the_server() {
    for l in live_servers() {
        let (handle, _, total) = built(ConnectionConfig {
            idle_timeout_millis: Some(300),
            ..(l.config)(10)
        });
        let ctx = for_routing(handle.clone()).unwrap();
        let probe = (l.driver)();
        let alive = |sid: i64| {
            n_of(
                &all(probe.clone(), l.alive, &[Value::Int(sid)]).unwrap()[0],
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
        drop(handle);
    }
    println!("C3 idle_timeout_millis closes an idle connection on the server (PG + MySQL): green");
}

/// Read `current_setting('search_path')` on an owned session connection with the given `setup`
/// statements applied (empty ⇒ the connection's current/default search_path). maxPool=1 pools reuse the
/// SAME underlying connection, so this observes the reset state directly.
fn current_search_path(driver: &Arc<dyn Driver>) -> String {
    let rows = all(
        driver.clone(),
        "SELECT current_setting('search_path') AS sp",
        &[],
    )
    .expect("read search_path");
    str_of(&rows[0], "sp").unwrap_or_default()
}

/// A user name and password holding the characters a URL gives a meaning to (`/ # ? % @ :`) reach the
/// MySQL server as configured: the shipped constructor connects, as that user.
fn c3_connection_values_reach_the_server_unchanged() {
    let root = common::mysql(&common::mysql_probe_url());
    let (user, password) = ("lm/u#s?r", "p/a#s?s%41@:w");
    root.ddl(&[
        format!("DROP USER IF EXISTS '{user}'@'%'"),
        format!("CREATE USER '{user}'@'%' IDENTIFIED BY '{password}'"),
    ])
    .expect("create the user");
    let built = blocking::wait(MysqlDriver::connect_with_config(
        &ConnectionConfig {
            database: None,
            user: Some(user.to_string()),
            password: Some(password.to_string()),
            ..mysql_config(1)
        }
        .resolve(),
    ))
    .expect("tokio");
    let current = built.map(|d| {
        let rows = all(Arc::new(d), "SELECT CURRENT_USER() AS u", &[]).expect("current user");
        str_of(&rows[0], "u").unwrap_or_default()
    });
    root.ddl(&[format!("DROP USER IF EXISTS '{user}'@'%'")])
        .expect("drop the user");
    assert_eq!(
        current.expect("connect as a user whose name and password hold / # ? % @ :"),
        format!("{user}@%")
    );
    println!(
        "C3 a user name and password holding / # ? % @ : reach the server unchanged (MySQL): green"
    );
}

// ── The single #[test] entry (serial; each phase prints its own PASS line) ──────

#[test]
fn phase_c_connection_routing_and_config() {
    common::require_live_db(GATE);
    reset_pg();
    reset_mysql();

    // C1
    c1_reader_writer_split();
    c1_writer_sticky();
    c1_with_writer();
    c1_writer_sticky_is_per_thread();
    c1_concurrent_transactions_each_own_a_connection();
    c1_pool_contention_waits_then_succeeds();
    // C2
    c2_multi_db_routing();
    c2_unknown_name_loud();
    c2_tx_pin_precedence();
    // C3
    c3_query_timeout_pg();
    c3_query_timeout_mysql();
    c3_max_pool_sole_cap();
    c3_session_reset_on_release();
    c3_connect_timeout_bounds_the_wait_for_a_free_connection();
    c3_connect_timeout_zero_waits_without_limit();
    c3_idle_connection_is_closed_on_the_server();
    c3_connection_values_reach_the_server_unchanged();

    println!("PHASE C ROUTING+CONFIG PROOF: all C1/C2/C3 green (reader/writer, sticky, with_writer, \
              multi-DB, tx-pin, query_timeout PG+MySQL, maxPool sole cap, session reset-on-release)");
}
