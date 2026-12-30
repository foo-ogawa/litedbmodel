//! A connection whose statement took too long, and one that broke, on each server: the scenarios the other languages run too.
//! Gated like the other live suites:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p livedb_runner --features livedb --test broken_connections

#![cfg(feature = "livedb")]

#[path = "own_database/mod.rs"]
mod own_database;

use std::sync::Barrier;
use std::time::{Duration, Instant};

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{BehaviorError, ConfigDialect, DBModel, TransactionOptions};
use own_database::{int, ok, Database};

fn session(kind: ConfigDialect) -> i64 {
    let sql = match kind {
        ConfigDialect::Postgres => "SELECT pg_backend_pid()::bigint AS s",
        _ => "SELECT @@pseudo_thread_id AS s", // it calls no function, so it is sent again
    };
    int(&ok(DBModel::query(sql, &[]))[0], "s")
}

/// The sessions of three requests at the same time: nobody uses them afterwards.
fn sessions(kind: ConfigDialect, first: Option<&str>) -> Vec<i64> {
    const TOGETHER: usize = 6; // more than the connections a retry looks at, and all of the pool
    let together = Barrier::new(TOGETHER);
    let request = || {
        Middleware::run(|| {
            if let Some(sql) = first {
                DBModel::execute(sql, &[]).unwrap();
            }
            let used = session(kind);
            together.wait();
            used
        })
    };
    std::thread::scope(|threads| {
        let requests = [(); TOGETHER].map(|()| threads.spawn(request));
        requests.map(|r| r.join().unwrap()).to_vec()
    })
}

type Statement<'a> = &'a dyn Fn() -> Result<(), BehaviorError>;

fn save(v: i64) -> Result<(), BehaviorError> {
    DBModel::execute(&format!("INSERT INTO t (v) VALUES ({v})"), &[]).map(|_| ())
}

fn a_connection_is_used_again_after_a_statement_over_its_time_failed(kind: ConfigDialect) {
    let db = Database::open(kind, "scp_broken_connections_rust", Some(1));
    // The limit of MySQL is not one of SLEEP().
    let (slow, said) = match kind {
        ConfigDialect::Postgres => ("SELECT pg_sleep(20)::text AS v", "57014"),
        _ => (
            "SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b, information_schema.COLLATIONS c \
             WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''",
            "maximum statement execution time exceeded",
        ),
    };
    Middleware::run(|| {
        let (used, from) = (session(kind), Instant::now());
        let failure = DBModel::query(slow, &[]).unwrap_err().message;
        assert!(failure.contains(said), "{failure}");
        assert!(from.elapsed() < Duration::from_secs(5));
        assert_eq!(session(kind), used);
        let work = || {
            assert_eq!(session(kind), used);
            save(1)
        };
        ok(DBModel::transaction(work, TransactionOptions::default()));
    });
    assert_eq!(db.see("SELECT v FROM t"), [1]);
}

// @verifies FR-040-02, FR-040-03
#[test]
fn a_connection_is_used_again_after_a_statement_over_its_time_failed_postgres() {
    a_connection_is_used_again_after_a_statement_over_its_time_failed(ConfigDialect::Postgres);
}

/// Ends the session `id` from outside.
fn kill(db: &Database, kind: ConfigDialect, id: i64) {
    let (kill, alive) = match kind {
        ConfigDialect::Postgres => (
            format!("SELECT CASE WHEN pg_terminate_backend({id}) THEN 1 ELSE 0 END::bigint AS v"),
            format!("SELECT pid::bigint AS v FROM pg_stat_activity WHERE pid = {id}"),
        ),
        _ => (
            format!("KILL {id}"),
            format!("SELECT id AS v FROM information_schema.processlist WHERE id = {id}"),
        ),
    };
    db.see(&kill);
    let until = Instant::now() + Duration::from_secs(5);
    while !db.see(&alive).is_empty() {
        assert!(Instant::now() < until, "{id} is still there");
    }
}

fn a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it(kind: ConfigDialect) {
    let db = Database::open(kind, "scp_broken_connections_rust", None);
    // The function goes on after the failures.
    let work = || {
        let used = session(kind);
        save(1)?;
        kill(&db, kind, used);
        assert!([save(2), save(3)].iter().all(Result::is_err));
        Ok(())
    };
    Middleware::run(|| {
        assert!(DBModel::transaction(work, TransactionOptions::default()).is_err());
    });
    assert!(db.see("SELECT v FROM t").is_empty());
}

// @verifies FR-040-01
#[test]
fn a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it_postgres() {
    a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it(ConfigDialect::Postgres);
}

// @verifies FR-040-01, FR-040-04
#[test]
fn a_connection_that_broke_while_nobody_used_it_is_not_the_one_of_the_next_request_postgres() {
    the_next_request_has_another_connection(ConfigDialect::Postgres, None);
}

/// `ends`: what each connection runs for the server to close it by itself; `None`: another connection ends them.
fn the_next_request_has_another_connection(kind: ConfigDialect, ends: Option<&str>) {
    let db = Database::open(kind, "scp_broken_connections_rust", None);
    let read = || DBModel::query("SELECT v FROM t", &[]).map(|_| ());
    let once = TransactionOptions {
        retry_on_error: false,
        ..TransactionOptions::default()
    };
    let write = || DBModel::transaction(|| save(7), once.clone());
    let raw = || DBModel::execute("CREATE TABLE u (v INTEGER)", &[]).map(|_| ());
    let count = || DBModel::query("SELECT COUNT(*) AS n FROM t", &[]).map(|_| ());
    let calls = || DBModel::query("SELECT COALESCE(1, 0) AS n FROM t", &[]).map(|_| ());
    let mut uses: Vec<(&str, Statement)> =
        vec![("a read", &read), ("a write", &write), ("a count", &count)];
    // MySQL is asked before a statement that may not be sent twice, but only after a second.
    if kind == ConfigDialect::Postgres || ends.is_some() {
        uses.push(("raw SQL", &raw));
        uses.push(("a read that calls a function", &calls));
    }
    for (name, next) in uses {
        let broken = sessions(kind, ends);
        match ends {
            None => broken.iter().for_each(|id| kill(&db, kind, *id)),
            Some(_) => std::thread::sleep(Duration::from_millis(1500)),
        }
        Middleware::run(|| {
            next().unwrap_or_else(|e| panic!("{name}: {}", e.message));
            assert!(!broken.contains(&session(kind)), "{name}");
        });
    }
    assert_eq!(db.see("SELECT v FROM t"), [7]);
}
