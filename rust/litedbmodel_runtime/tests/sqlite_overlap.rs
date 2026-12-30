//! Two overlapping transactions on one SQLite database file configured with `DBModel::set_config`.
//!
//! A writes, then waits inside its transaction (up to `hold`) while B, on another thread, starts. Expected:
//!   (ア) a write B was told succeeded stays, also when A rolls back
//!   (イ) B never sees A's uncommitted rows
//!   (ウ) B's transaction waits and succeeds, or fails with a lock / timeout error
#![cfg(feature = "livedb")]

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    BehaviorError, ConfigDialect, DBConfig, DBConfigOptions, DBModel, TransactionOptions,
};
use std::sync::mpsc::channel;
use std::sync::Mutex;
use std::time::Duration;

#[path = "../../orm_bench/src/gen/sqlite.rs"]
#[allow(clippy::all, dead_code, non_snake_case)]
mod repo;

// @implements TX-12
const DDL: &str =
    "CREATE TABLE benchmark_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT)";
// @implements TX-12
const SHORT: f64 = 0.5;
// @implements TX-12
const LONG: f64 = 8.0; // past rusqlite's default busy timeout (5 s)

/// `set_config` configures the process: one case at a time.
// @implements TX-12
static CONFIGURED: Mutex<()> = Mutex::new(());

// @implements TX-12
#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Tx,
    TxRollback,
    Bare,
    Read,
}

// @implements TX-12
#[derive(Debug, Default)]
struct Outcome {
    a: String,
    b_error: Option<String>,
    b_value: Option<String>,
    rows: Vec<String>,
}

// @implements TX-12
fn add(name: &str) -> Result<(), BehaviorError> {
    repo::create(format!("{name}@x"), name.to_string())
}

// @implements TX-12
fn cancel(who: &str) -> BehaviorError {
    BehaviorError::new("CANCEL", who)
}

// @implements TX-12
fn text(e: &BehaviorError) -> String {
    format!("{} {}", e.code, e.message.lines().next().unwrap_or(""))
}

/// B's work, in a request of its own.
// @implements TX-12
fn run_b(kind: Kind) -> (Option<String>, Option<String>) {
    match kind {
        Kind::Tx | Kind::TxRollback => {
            let out = Middleware::run(|| {
                DBModel::transaction(
                    || {
                        add("b1")?;
                        if kind == Kind::TxRollback {
                            return Err(cancel("B"));
                        }
                        Ok(())
                    },
                    TransactionOptions::default(),
                )
            });
            (out.err().map(|e| text(&e)), None)
        }
        Kind::Bare => (Middleware::run(|| add("b1")).err().map(|e| text(&e)), None),
        Kind::Read => match Middleware::run(|| repo::findUnique("a1@x".to_string())) {
            Ok(user) => (None, user.and_then(|u| u.name)),
            Err(e) => (Some(text(&e)), None),
        },
    }
}

// @implements TX-12
fn a_result(out: Result<(), BehaviorError>) -> String {
    match out {
        Ok(()) => "committed".to_string(),
        Err(e) if e.code == "CANCEL" => "rolled back".to_string(),
        Err(e) => format!("FAILED {}", text(&e)),
    }
}

// @implements TX-12
fn overlap(name: &str, kind: Kind, a_rollback: bool, hold: f64) -> Outcome {
    let _one = CONFIGURED.lock().unwrap_or_else(|e| e.into_inner());
    let path =
        std::env::temp_dir().join(format!("sqlite-overlap-{}-{name}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let path = path.to_str().expect("utf-8 path").to_string();
    let other = rusqlite::Connection::open(&path).expect("open");
    other.execute_batch(DDL).expect("ddl");
    DBModel::set_config(
        DBConfig {
            driver: Some(ConfigDialect::Sqlite),
            database: path.clone(),
            // SQLite has no use for it: it is ignored.
            search_path: Some("app".into()),
            ..Default::default()
        },
        DBConfigOptions::default(),
    )
    .expect("set_config");

    let (written_tx, written_rx) = channel::<()>();
    let (done_tx, done_rx) = channel::<()>();
    let written_tx = Mutex::new(written_tx);
    let done_rx = Mutex::new(done_rx);
    let (a, (b_error, b_value)) = std::thread::scope(|s| {
        let a = s.spawn(|| {
            a_result(Middleware::run(|| {
                DBModel::transaction(
                    || {
                        add("a1")?;
                        let _ = written_tx.lock().unwrap().send(());
                        let _ = done_rx
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs_f64(hold));
                        add("a2")?;
                        if a_rollback {
                            return Err(cancel("A"));
                        }
                        Ok(())
                    },
                    TransactionOptions::default(),
                )
            }))
        });
        let b = s.spawn(move || {
            written_rx
                .recv_timeout(Duration::from_secs(20))
                .expect("A wrote");
            let (error, value) = run_b(kind);
            let _ = done_tx.send(());
            (error, value)
        });
        let b = b.join().expect("B");
        (a.join().expect("A"), b)
    });

    let mut statement = other
        .prepare("SELECT name FROM benchmark_users ORDER BY name")
        .expect("read");
    let rows = statement
        .query_map([], |r| r.get::<_, String>(0))
        .expect("read")
        .map(|r| r.expect("row"))
        .collect();
    let outcome = Outcome {
        a,
        b_error,
        b_value,
        rows,
    };
    println!("B={kind:?} A_rollback={a_rollback} hold={hold} -> {outcome:?}");
    outcome
}

// @implements TX-12
fn locked_or_timeout(error: &str) -> bool {
    let error = error.to_lowercase();
    ["locked", "busy", "timeout", "timed out"]
        .iter()
        .any(|word| error.contains(word))
}

// @verifies TX-12-01, CONF-8
#[test]
fn tx_a_commits() {
    let r = overlap("tx_a_commits", Kind::Tx, false, SHORT);
    assert_eq!((r.a.as_str(), &r.b_error), ("committed", &None), "{r:?}");
    assert_eq!(r.rows, ["a1", "a2", "b1"], "{r:?}");
}

// @verifies TX-12-01
#[test]
fn tx_a_rolls_back() {
    let r = overlap("tx_a_rolls_back", Kind::Tx, true, SHORT);
    assert_eq!((r.a.as_str(), &r.b_error), ("rolled back", &None), "{r:?}");
    assert_eq!(r.rows, ["b1"], "{r:?}");
}

// @verifies TX-12-01
#[test]
fn tx_b_rolls_back() {
    let r = overlap("tx_b_rolls_back", Kind::TxRollback, false, SHORT);
    assert_eq!(r.a, "committed", "{r:?}");
    assert_eq!(r.b_error.as_deref(), Some("CANCEL B"), "{r:?}");
    assert_eq!(r.rows, ["a1", "a2"], "{r:?}");
}

// @verifies TX-12-01
#[test]
fn tx_long_hold() {
    let r = overlap("tx_long_hold", Kind::Tx, true, LONG);
    assert_eq!(r.a, "rolled back", "{r:?}");
    match &r.b_error {
        None => assert_eq!(r.rows, ["b1"], "{r:?}"),
        Some(e) => assert!(locked_or_timeout(e) && r.rows.is_empty(), "{r:?}"),
    }
}

// @verifies TX-12-01
#[test]
fn bare_write_a_rolls_back() {
    let r = overlap("bare", Kind::Bare, true, SHORT);
    assert!(r.b_error.is_some() || r.rows == ["b1"], "{r:?}");
}

// @verifies TX-12-01
#[test]
fn read_a_rolls_back() {
    let r = overlap("read", Kind::Read, true, SHORT);
    assert_eq!(r.b_value, None, "{r:?}");
}
