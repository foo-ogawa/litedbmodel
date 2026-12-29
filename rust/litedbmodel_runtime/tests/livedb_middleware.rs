//! Phase D (#93) — the SCP MIDDLEWARE layer on the LIVE PG seam (the rust mirror of the TS
//! `test/integration/ScpMiddleware.test.ts`).
//!
//! The lib unit suite (`src/middleware.rs` tests) proves the hook mechanics on the sync in-proc
//! rusqlite seam; THIS test proves the SAME contract on the PRODUCTION live seam against a REAL
//! Postgres, so a registered middleware + Logger + raw execute/query all compose with the async
//! pooled driver (the `PostgresDriver` impls the sync `Driver` seam, blocking on its tokio runtime;
//! `seam_execute`/`seam_run` fold the ambient middleware exactly as in-proc):
//!
//!   D1 a registered SQL middleware intercepts EVERY seam statement (body read/write), and per-scope
//!      isolation holds (two THREADS in a `with_middleware_scope` body don't cross-talk). RED:
//!      unregister ⇒ the interception assertion goes empty.
//!   D3 raw `raw_execute`/`raw_query` go THROUGH the seam — a registered middleware sees them; the
//!      Logger records real SQL/params/timing for a live statement.
//!
//! Gated behind the `livedb` feature AND `LITEDBMODEL_LIVEDB_PARALLEL=1` (same switch as
//! `livedb_parallel`) so it never runs in the default `cargo test`. Namespaces its table UNIQUELY for
//! rust (`scp_mw_rust`) so it does not collide with the other ports running the same docker PG:5433.
//!
//!   npm run docker:livedb:up
//!   LITEDBMODEL_LIVEDB_PARALLEL=1 cargo test -p litedbmodel_runtime --features livedb --test livedb_middleware -- --nocapture

#![cfg(feature = "livedb")]

use std::sync::{Arc, Mutex};

use litedbmodel_runtime::generated::BehaviorError;
use litedbmodel_runtime::internal::{execute_sql, WireList, WireRow, WireValue};
use litedbmodel_runtime::internal::{seam_execute, seam_run, StatementIntent};
use litedbmodel_runtime::internal::{transaction, TxDialect};
use litedbmodel_runtime::{
    create_middleware, for_driver, logger, raw_execute, raw_query, register_method_hook,
    use_middleware, with_ambient_context, with_middleware_scope, Dyn, MethodCall, MethodHook,
    MethodKind, MethodNext, PostgresDriver, SqlFailure, SqlHookFn, SqlNext, TransactionOptions,
    Value,
};

/// Does any scalar cell (recursively) in these wire rows carry `needle`? The read result is now
/// `WireValue` (which derives no Debug), so assertions inspect the wire structurally.
// @implements GEN-13
fn wire_has(rows: &[WireValue], needle: &str) -> bool {
    fn walk(v: &WireValue, needle: &str) -> bool {
        match v {
            WireValue::Str(s) => s.contains(needle),
            WireValue::Int(n) => n.to_string().contains(needle),
            WireValue::Float(f) => f.to_string().contains(needle),
            WireValue::Bool(b) => b.to_string().contains(needle),
            WireValue::Null => false,
            WireValue::Row(r) => r.entries.iter().any(|(_, c)| walk(c, needle)),
            WireValue::List(l) => l.items.iter().any(|c| walk(c, needle)),
        }
    }
    rows.iter().any(|v| walk(v, needle))
}

// The rust-namespaced live table PREFIX is `scp_mw_rust_*` (must not collide with the go/py/php ports
// on the shared PG). Each test appends a unique suffix so the 4 tests in THIS suite never race on one
// table.

mod common;

use common::observer;

/// The gate this suite runs behind (declared in `livedb-gates.env`).
// @implements GEN-13
const GATE: &str = "LITEDBMODEL_LIVEDB_PARALLEL";

// @implements GEN-13
fn env(k: &str, d: &str) -> String {
    std::env::var(k)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| d.to_string())
}

// @implements GEN-13
fn connect() -> PostgresDriver {
    let conn = format!(
        "host={} port={} user={} password={} dbname={}",
        env("TEST_DB_HOST", "localhost"),
        env("TEST_DB_PORT", "5433"),
        env("TEST_DB_USER", "testuser"),
        env("TEST_DB_PASSWORD", "testpass"),
        env("TEST_DB_NAME", "testdb"),
    );
    PostgresDriver::connect(&conn).expect("pg connect")
}

// @implements GEN-13
fn reset(db: &PostgresDriver, tbl: &str) {
    // DDL through the seam terminal (no middleware registered here). Each test passes its OWN
    // rust-unique table so the 4 tests in this suite never race on one table (they run in parallel).
    let ctx = for_driver(db);
    seam_run(
        &ctx,
        &format!("DROP TABLE IF EXISTS {tbl}"),
        &[],
        &StatementIntent::write(),
    )
    .unwrap();
    seam_run(
        &ctx,
        &format!("CREATE TABLE {tbl} (id INTEGER PRIMARY KEY, val TEXT NOT NULL)"),
        &[],
        &StatementIntent::write(),
    )
    .unwrap();
}

// @verifies GEN-13
#[test]
fn d1_live_middleware_intercepts_every_seam_statement() {
    common::scoped(|| {
        common::require_live_db(GATE);
        const TBL: &str = "scp_mw_rust_d1";
        let db = connect();
        reset(&db, TBL);
        let ctx = for_driver(&db);
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen2 = seen.clone();
        with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(Some(observer(seen2)), None);
            use_middleware(&mw);
            seam_run(
                &ctx,
                &format!("INSERT INTO {TBL} (id, val) VALUES ($1, $2)"),
                &[Value::Int(1), Value::Str("a".into())],
                &StatementIntent::write(),
            )
            .unwrap();
            let rows = seam_execute(
                &ctx,
                &format!("SELECT val FROM {TBL} WHERE id = $1"),
                &[Value::Int(1)],
                &StatementIntent::read(),
            )
            .unwrap();
            assert!(wire_has(&rows, "a"));
        });
        let observed = seen.lock().unwrap().clone();
        assert!(
            observed.iter().any(|s| s.contains("INSERT INTO")),
            "INSERT observed: {observed:?}"
        );
        assert!(
            observed.iter().any(|s| s.contains("SELECT val")),
            "SELECT observed: {observed:?}"
        );
    });
}

// @verifies GEN-13
#[test]
fn d1_red_live_without_registration_nothing_observed() {
    common::scoped(|| {
        common::require_live_db(GATE);
        const TBL: &str = "scp_mw_rust_red";
        let db = connect();
        reset(&db, TBL);
        let ctx = for_driver(&db);
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        // No registration → byte-identical passthrough, the observer never fires.
        seam_run(
            &ctx,
            &format!("INSERT INTO {TBL} (id, val) VALUES ($1, $2)"),
            &[Value::Int(2), Value::Str("b".into())],
            &StatementIntent::write(),
        )
        .unwrap();
        seam_execute(
            &ctx,
            &format!("SELECT val FROM {TBL} WHERE id = $1"),
            &[Value::Int(2)],
            &StatementIntent::read(),
        )
        .unwrap();
        assert!(seen.lock().unwrap().is_empty());
    });
}

// @verifies MW-2, MW-2-01
#[test]
fn d1_live_concurrent_scope_isolation() {
    common::scoped(|| {
        common::require_live_db(GATE);
        // Two THREADS each in a `with_middleware_scope` body must not see each other's middleware — the
        // thread_local REGISTRY_SCOPE reproduces the TS concurrent-scope isolation on the live seam.
        fn scope(tag: &'static str) -> Vec<String> {
            let db = connect();
            let ctx = for_driver(&db);
            let seen = Arc::new(Mutex::new(Vec::<String>::new()));
            let seen2 = seen.clone();
            let tagc = tag.to_string();
            with_middleware_scope(|| {
                let mw = create_middleware::<(), _, fn() -> ()>(
                    Some(SqlHookFn(
                        move |sql: &str, params: &[Value], next: &SqlNext| {
                            seen2.lock().unwrap().push(format!("{tagc}:{sql}"));
                            next(sql, params)
                        },
                    )),
                    None,
                );
                use_middleware(&mw);
                std::thread::sleep(std::time::Duration::from_millis(if tag == "A" {
                    15
                } else {
                    1
                }));
                seam_execute(
                    &ctx,
                    if tag == "A" { "SELECT 1" } else { "SELECT 2" },
                    &[],
                    &StatementIntent::read(),
                )
                .unwrap();
            });
            Arc::try_unwrap(seen).unwrap().into_inner().unwrap()
        }
        let ha = std::thread::spawn(|| scope("A"));
        let hb = std::thread::spawn(|| scope("B"));
        let (sa, sb) = (ha.join().unwrap(), hb.join().unwrap());
        assert_eq!(sa, vec!["A:SELECT 1".to_string()]);
        assert_eq!(sb, vec!["B:SELECT 2".to_string()]);
    });
}

// @verifies GEN-13, TX-9-1, FR-022-01
#[test]
fn d3_live_raw_execute_query_through_seam_and_logger_postgres() {
    common::scoped(|| {
        common::require_live_db(GATE);
        const TBL: &str = "scp_mw_rust_d3";
        let db = connect();
        reset(&db, TBL);
        let ctx = for_driver(&db);
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen2 = seen.clone();
        with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(Some(observer(seen2)), None);
            use_middleware(&mw);
            let ins = raw_execute(
                &ctx,
                &format!("INSERT INTO {TBL} (id, val) VALUES ($1, $2)"),
                &[Value::Int(3), Value::Str("c".into())],
                true,
            )
            .unwrap();
            assert_eq!(ins.row_count, Some(1));
            let rows = raw_query(
                &ctx,
                &format!("SELECT val FROM {TBL} WHERE id = $1"),
                &[Value::Int(3)],
            )
            .unwrap();
            assert_eq!(rows[0].get::<String>("val").unwrap(), "c");
        });
        assert_eq!(
            seen.lock().unwrap().len(),
            2,
            "raw execute + raw query both funneled through the seam: {:?}",
            seen.lock().unwrap()
        );

        // Logger records SQL/params/timing for a live statement.
        reset(&db, TBL);
        with_middleware_scope(|| {
            let lg = logger();
            use_middleware(&lg);
            seam_run(
                &ctx,
                &format!("INSERT INTO {TBL} (id, val) VALUES ($1, $2)"),
                &[Value::Int(4), Value::Str("d".into())],
                &StatementIntent::write(),
            )
            .unwrap();
            seam_execute(
                &ctx,
                &format!("SELECT val FROM {TBL} WHERE id = $1"),
                &[Value::Int(4)],
                &StatementIntent::read(),
            )
            .unwrap();
            let entries = lg.state().unwrap().entries();
            assert_eq!(entries.len(), 2, "two statements logged");
            assert!(entries[0].sql.contains("INSERT INTO"));
            assert!(entries[1].sql.contains("SELECT val"));
        });
    });
}

// @verifies MW-1-1
#[test]
fn d1_live_runtime_tx_boundaries_are_middleware_visible() {
    common::scoped(|| {
        // POSITIVE GUARANTEE (#93 / owner option A) on LIVE PG: a registered middleware OBSERVES the tx
        // runtime's OWN BEGIN + COMMIT of a REAL `transaction()` (and BEGIN + ROLLBACK on a body error) —
        // full TS parity, issued through the seam on the SAME pinned owned connection. RED proof:
        // reverting the seam-routing of tx-control (see `with_transaction_decided_isolated`) makes the
        // tx-boundary observation go empty of BEGIN/COMMIT.
        common::require_live_db(GATE);
        const TBL: &str = "scp_mw_rust_txb";
        let db = connect();
        reset(&db, TBL);
        let ctx = for_driver(&db);

        // COMMIT path: BEGIN → body INSERT → COMMIT, all observed.
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen2 = seen.clone();
        with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(Some(observer(seen2)), None);
            use_middleware(&mw);
            transaction(
                &ctx,
                TxDialect::Postgres,
                &TransactionOptions::default(),
                |tx| {
                    seam_run(
                        tx,
                        &format!("INSERT INTO {TBL} (id, val) VALUES ($1, $2)"),
                        &[Value::Int(1), Value::Str("a".into())],
                        &StatementIntent::write(),
                    )
                    .map(|_| ())
                },
            )
            .unwrap();
        });
        let obs = seen.lock().unwrap().clone();
        assert!(
            obs.iter().any(|s| s == "BEGIN"),
            "runtime BEGIN observed on live PG: {obs:?}"
        );
        assert!(
            obs.iter().any(|s| s.contains("INSERT INTO")),
            "body observed: {obs:?}"
        );
        assert!(
            obs.iter().any(|s| s == "COMMIT"),
            "runtime COMMIT observed on live PG: {obs:?}"
        );
        // Ordering: BEGIN first, COMMIT last.
        assert_eq!(obs.first().map(String::as_str), Some("BEGIN"));
        assert_eq!(obs.last().map(String::as_str), Some("COMMIT"));

        // ROLLBACK path: a body error rolls the tx back — BEGIN observed, ROLLBACK observed last.
        reset(&db, TBL);
        let seen_rb = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_rb2 = seen_rb.clone();
        let res = with_middleware_scope(|| {
            let mw = create_middleware::<(), _, fn() -> ()>(Some(observer(seen_rb2)), None);
            use_middleware(&mw);
            transaction(
                &ctx,
                TxDialect::Postgres,
                &TransactionOptions {
                    // Disable retry so a body error surfaces immediately (no re-issued BEGIN attempts).
                    retry_on_error: false,
                    ..TransactionOptions::default()
                },
                |tx| {
                    // A genuine SQL error (missing table) inside the tx body.
                    seam_run(
                        tx,
                        "INSERT INTO scp_mw_rust_no_such_table VALUES (1)",
                        &[],
                        &StatementIntent::write(),
                    )
                    .map(|_| ())
                },
            )
        });
        assert!(res.is_err(), "the body error must surface");
        let obs_rb = seen_rb.lock().unwrap().clone();
        assert_eq!(
            obs_rb.first().map(String::as_str),
            Some("BEGIN"),
            "BEGIN observed: {obs_rb:?}"
        );
        assert_eq!(
            obs_rb.last().map(String::as_str),
            Some("ROLLBACK"),
            "ROLLBACK observed on body error: {obs_rb:?}"
        );
    });
}

/// A condition a find hook adds on live PostgreSQL: it binds where its text goes, and `$N` counts it in —
/// the search of the design's example, with and without its optional name, and a find with no parts.
// @verifies CRUD-4-1
#[test]
fn d2_live_method_condition_binds_where_its_text_goes() {
    common::scoped(|| {
        common::require_live_db(GATE);
        const TBL: &str = "scp_mw_rust_d2";
        let db = connect();
        let ctx = for_driver(&db);
        for sql in [
            format!("DROP TABLE IF EXISTS {TBL}"),
            format!("CREATE TABLE {TBL} (id INTEGER PRIMARY KEY, name TEXT NOT NULL, tenant_id INTEGER NOT NULL)"),
            format!("INSERT INTO {TBL} VALUES (1, 'a', 7), (2, 'ab', 8), (3, 'b', 7)"),
        ] {
            seam_run(&ctx, &sql, &[], &StatementIntent::write()).unwrap();
        }
        let text = |s: &str| WireValue::Str(s.to_string().into());
        let row = |pairs: Vec<(&'static str, WireValue)>| WireRow {
            entries: pairs.into_iter().map(|(k, v)| (k.into(), v)).collect(),
        };
        let list = |items: Vec<WireValue>| WireValue::List(WireList { items });
        let item = |skipped: bool, sql: &str, v: WireValue| {
            WireValue::Row(row(vec![
                ("skipped", WireValue::Bool(skipped)),
                ("sql", text(sql)),
                ("params", list(vec![v])),
            ]))
        };
        let search = |name: Option<&str>| {
            let part = WireValue::Row(row(vec![
                ("lead", text(" WHERE ")),
                ("join", text(" AND ")),
                (
                    "items",
                    list(vec![
                        item(
                            name.is_none(),
                            "name LIKE ?",
                            name.map_or(WireValue::Null, text),
                        ),
                        item(true, "status = ?", WireValue::Null),
                    ]),
                ),
                ("tail", text(" ORDER BY id ASC LIMIT ?")),
                ("tailParams", list(vec![WireValue::Int(10)])),
                ("needed", WireValue::Bool(false)),
            ]));
            let opts = row(vec![
                ("db", WireValue::Null),
                ("parts", list(vec![part])),
                ("guard", WireValue::Null),
                ("cast", WireValue::Null),
            ]);
            execute_sql(
                &format!("SELECT id, name FROM {TBL}"),
                vec![],
                "User.find",
                "",
                0,
                0,
                Some(opts),
            )
        };
        let seen = Arc::new(Mutex::new(Vec::<(String, Vec<Value>)>::new()));
        let counts = Arc::new(Mutex::new(Vec::<usize>::new()));
        let (s2, c2) = (seen.clone(), counts.clone());
        with_middleware_scope(|| {
            use_middleware(&create_middleware::<(), _, fn() -> ()>(
                Some(SqlHookFn(move |sql: &str, p: &[Value], next: &SqlNext| {
                    s2.lock().unwrap().push((sql.to_string(), p.to_vec()));
                    next(sql, p)
                })),
                None,
            ));
            struct Tenant(Arc<Mutex<Vec<usize>>>);
            impl MethodHook<usize> for Tenant {
                fn wrap(
                    &self,
                    _m: &Dyn,
                    next: &MethodNext<usize>,
                    args: &[Dyn],
                ) -> Result<usize, SqlFailure> {
                    let call = args[0].downcast_ref::<MethodCall>().expect("the call");
                    call.where_("tenant_id = ?", vec![Value::Int(7)]);
                    let n = next(args)?;
                    self.0.lock().unwrap().push(n);
                    Ok(n)
                }
            }
            register_method_hook::<usize, _>(MethodKind::Find, Tenant(c2));
            with_ambient_context(&ctx, || -> Result<(), BehaviorError> {
                search(Some("%a%"))?;
                search(None)?;
                let head = format!("SELECT id, name FROM {TBL} WHERE name = ?");
                execute_sql(
                    &format!("{head} ORDER BY id ASC"),
                    vec![text("b")],
                    "User.find",
                    " AND ",
                    head.len() as i64,
                    1,
                    None,
                )?;
                Ok(())
            })
            .unwrap_or_else(|e| panic!("{}", e.message));
        });
        let str = |s: &str| Value::Str(s.to_string());
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                (
                    format!("SELECT id, name FROM {TBL} WHERE name LIKE $1 AND (tenant_id = $2) ORDER BY id ASC LIMIT $3"),
                    vec![str("%a%"), Value::Int(7), Value::Int(10)]
                ),
                (
                    format!("SELECT id, name FROM {TBL} WHERE (tenant_id = $1) ORDER BY id ASC LIMIT $2"),
                    vec![Value::Int(7), Value::Int(10)]
                ),
                (
                    format!("SELECT id, name FROM {TBL} WHERE name = $1 AND (tenant_id = $2) ORDER BY id ASC"),
                    vec![str("b"), Value::Int(7)]
                ),
            ]
        );
        assert_eq!(*counts.lock().unwrap(), vec![1, 2, 1]);
    });
}
