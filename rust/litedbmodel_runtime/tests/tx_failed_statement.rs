//! A statement of a transaction fails, or is dropped, and the body goes on and returns `Ok`: what is saved then is what
//! `Ok` says. Every test counts the rows from another connection.
//!
//! Gated behind the `livedb` feature and `LITEDBMODEL_TX_BOUNDARY=1`, like `tx_boundary.rs`.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::{
    for_driver, raw_execute, raw_query, sql_failure_of, transaction, ConstraintKind, Driver,
    ExecutionContext, MysqlDriver, PostgresDriver, SqlFailure, TransactionOptions, TxDialect,
    Value, WireValue,
};
use std::future::{poll_fn, Future};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::task::Poll;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::{sleep, timeout};

const GATE: &str = "LITEDBMODEL_TX_BOUNDARY";
const LOST: &str = "transaction_rolled_back";

/// `<table> (id PRIMARY KEY, n)`, with the rows 1 and 2 (`n` = 0), and a connection beside the ones of the test.
struct Db {
    dialect: TxDialect,
    ctx: ExecutionContext,
    beside: ExecutionContext,
    table: &'static str,
}
async fn db(dialect: TxDialect, table: &'static str) -> Db {
    common::require_live_db(GATE);
    let open = || async {
        let driver: Arc<dyn Driver> = match dialect {
            TxDialect::Mysql => Arc::new(MysqlDriver::connect(&common::mysql_url()).await.unwrap()),
            _ => Arc::new(PostgresDriver::connect(&common::pg_conn_string()).unwrap()),
        };
        for_driver(driver)
    };
    let db = Db {
        dialect,
        ctx: open().await,
        beside: open().await,
        table,
    };
    for sql in [
        format!("DROP TABLE IF EXISTS {table}"),
        format!("CREATE TABLE {table} (id INT PRIMARY KEY, n INT)"),
        format!("INSERT INTO {table} VALUES (1, 0), (2, 0)"),
    ] {
        run(&db.beside, &sql).await.unwrap();
    }
    db
}
async fn run(ctx: &ExecutionContext, sql: &str) -> Result<(), SqlFailure> {
    raw_execute(ctx, sql, &[], true).await.map(|_| ())
}
impl Db {
    fn insert(&self, id: u32) -> String {
        format!("INSERT INTO {} VALUES ({id}, 0)", self.table)
    }
    fn update(&self, id: u32) -> String {
        format!("UPDATE {} SET n = n + 1 WHERE id = {id}", self.table)
    }
    /// The ids above 2, which the transactions of a test have written.
    async fn saved(&self) -> Vec<i64> {
        let sql = format!("SELECT id FROM {} WHERE id > 2 ORDER BY id", self.table);
        let rows = raw_query(&self.beside, &sql, &[]).await.unwrap();
        rows.into_iter()
            .map(|row| match row {
                WireValue::Row(row) => match &row.entries[0].1 {
                    WireValue::Int(id) => *id,
                    _ => panic!("id"),
                },
                _ => panic!("row"),
            })
            .collect()
    }
    async fn close(self) {
        run(&self.beside, &format!("DROP TABLE {}", self.table))
            .await
            .unwrap();
    }
}
fn cause(e: &SqlFailure) -> &SqlFailure {
    sql_failure_of(std::error::Error::source(e).expect("a cause")).expect("of a statement")
}
/// Sends the statement, and drops it. Whether its answer was still on the way: it can also come at once.
async fn send_and_drop(f: impl Future) -> bool {
    let mut f = Box::pin(f);
    poll_fn(|cx| Poll::Ready(f.as_mut().poll(cx).is_pending())).await
}

// ── A violated constraint that the body catches ──

async fn caught(db: &Db) -> Result<(), SqlFailure> {
    let options = TransactionOptions::default();
    transaction(&db.ctx, db.dialect, &options, |tx| async move {
        run(&tx, &db.insert(3)).await?;
        let twice = run(&tx, &db.insert(1)).await.unwrap_err();
        assert_eq!(twice.constraint, Some(ConstraintKind::Unique));
        Ok::<_, SqlFailure>(())
    })
    .await
}

#[tokio::test]
async fn a_caught_failure_postgres() {
    let db = db(TxDialect::Postgres, "tx_failed_caught").await;
    let e = caught(&db).await.unwrap_err();
    assert_eq!(e.kind, LOST);
    assert_eq!(cause(&e).constraint, Some(ConstraintKind::Unique));
    assert!(e.message.contains("savepoint"));
    assert!(db.saved().await.is_empty());

    // The statement alone was undone with a savepoint: the rest is saved.
    let options = TransactionOptions::default();
    transaction(&db.ctx, db.dialect, &options, |tx| {
        let db = &db;
        async move {
            run(&tx, &db.insert(3)).await?;
            run(&tx, "SAVEPOINT s").await?;
            assert!(run(&tx, &db.insert(1)).await.is_err());
            run(&tx, "ROLLBACK TO SAVEPOINT s").await?;
            run(&tx, &db.insert(4)).await
        }
    })
    .await
    .unwrap();
    assert_eq!(db.saved().await, [3, 4]);
    db.close().await;
}

#[tokio::test]
async fn a_caught_failure_mysql() {
    let db = db(TxDialect::Mysql, "tx_failed_caught").await;
    caught(&db).await.unwrap();
    assert_eq!(db.saved().await, [3]);

    // A lock wait that times out undoes the statement alone, unless the server is set to undo all.
    let held = Arc::new(Notify::new());
    let holder = tokio::spawn({
        let (beside, update, held) = (db.beside.clone(), db.update(1), held.clone());
        async move {
            transaction(
                &beside,
                TxDialect::Mysql,
                &TransactionOptions::default(),
                |tx| {
                    let (update, held) = (update.clone(), held.clone());
                    async move {
                        run(&tx, &update).await?;
                        held.notify_one();
                        sleep(Duration::from_millis(2500)).await;
                        Ok::<_, SqlFailure>(())
                    }
                },
            )
            .await
        }
    });
    held.notified().await;
    let options = TransactionOptions::default();
    transaction(&db.ctx, db.dialect, &options, |tx| {
        let db = &db;
        async move {
            run(&tx, "SET innodb_lock_wait_timeout = 1").await?;
            run(&tx, &db.insert(4)).await?;
            assert_eq!(run(&tx, &db.update(1)).await.unwrap_err().kind, "retryable");
            run(&tx, &db.insert(5)).await
        }
    })
    .await
    .unwrap();
    holder.await.unwrap().unwrap();
    assert_eq!(db.saved().await, [3, 4, 5]);
    db.close().await;
}

// ── A deadlock that the body catches: MySQL has undone the whole transaction ──

/// The body writes 3, loses a deadlock against another transaction, and writes 4: after the deadlock, or beside it.
/// Then it returns `Ok`, or passes the failure on.
async fn deadlock(
    db: &Db,
    options: &TransactionOptions,
    (together, pass_on): (bool, bool),
) -> (u32, Result<(), SqlFailure>) {
    let (ours, theirs) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let other = tokio::spawn({
        let (beside, ours, theirs) = (db.beside.clone(), ours.clone(), theirs.clone());
        let (first, second) = (db.update(2), db.update(1));
        // It has changed more rows, so that the server gives up the other one.
        let many: Vec<String> = (100..200).map(|id| format!("({id}, 0)")).collect();
        let many = format!("INSERT INTO {} VALUES {}", db.table, many.join(", "));
        async move {
            let once = TransactionOptions {
                retry_on_error: false,
                rollback_only: true,
                ..Default::default()
            };
            transaction(&beside, TxDialect::Mysql, &once, |tx| {
                let (ours, theirs) = (ours.clone(), theirs.clone());
                let (first, second, many) = (first.clone(), second.clone(), many.clone());
                async move {
                    run(&tx, &many).await?;
                    run(&tx, &first).await?;
                    ours.notified().await;
                    theirs.notify_one();
                    run(&tx, &second).await // waits for the row that the body holds
                }
            })
            .await
        }
    });
    let runs = AtomicU32::new(0);
    let out = transaction(&db.ctx, db.dialect, options, |tx| {
        let first = runs.fetch_add(1, Ordering::Relaxed) == 0;
        let (ours, theirs) = (&ours, &theirs);
        async move {
            run(&tx, &db.insert(3)).await?;
            if !first {
                return run(&tx, &db.insert(4)).await;
            }
            run(&tx, &db.update(1)).await?;
            ours.notify_one();
            theirs.notified().await;
            sleep(Duration::from_millis(300)).await;
            let (update, insert) = (db.update(2), db.insert(4));
            let (lost, after) = if together {
                tokio::join!(run(&tx, &update), run(&tx, &insert))
            } else {
                let lost = run(&tx, &update).await;
                (lost, run(&tx, &insert).await)
            };
            let lost = lost.unwrap_err();
            assert_eq!(lost.kind, "retryable");
            let after = after.unwrap_err(); // it would have been committed alone
            assert_eq!(cause(&after).kind, "retryable");
            match pass_on {
                true => Err(lost),
                false => Ok::<_, SqlFailure>(()),
            }
        }
    })
    .await;
    other.await.unwrap().unwrap();
    (runs.into_inner(), out)
}

#[tokio::test]
async fn a_caught_deadlock_mysql() {
    let db = db(TxDialect::Mysql, "tx_failed_deadlock").await;
    let once = TransactionOptions {
        retry_on_error: false,
        ..Default::default()
    };
    for how in [(false, false), (true, false), (false, true), (true, true)] {
        let (runs, out) = deadlock(&db, &once, how).await;
        let e = out.unwrap_err();
        assert_eq!((runs, e.kind.as_str()), (1, "retryable"), "{how:?}");
        if !how.1 {
            assert!(e.message.contains("nothing was saved") && !e.message.contains("savepoint"));
        }
        assert!(db.saved().await.is_empty(), "{how:?}");

        let (runs, out) = deadlock(&db, &TransactionOptions::default(), how).await;
        out.unwrap();
        assert_eq!((runs, db.saved().await), (2, vec![3, 4]), "{how:?}");
        run(
            &db.beside,
            &format!("DELETE FROM {} WHERE id > 2", db.table),
        )
        .await
        .unwrap();
    }
    db.close().await;
}

// ── A statement that is dropped before its answer came ──

/// The statement of MySQL takes a while, so that its answer is on the way however fast the server is: that to its
/// preparation, or that to the statement itself.
async fn dropped(db: &Db, id: i64, go_on: bool) -> Result<(), SqlFailure> {
    let options = TransactionOptions::default();
    let done = transaction(&db.ctx, db.dialect, &options, |tx| async move {
        run(&tx, &db.insert(3)).await?;
        let mark = match db.dialect {
            TxDialect::Mysql => ["?", "?", "?", "? + SLEEP(0.2)"],
            _ => ["$1::int8", "$2::int8", "$3::int8", "$4::int8"],
        };
        let [a, b, c, d] = mark;
        let sql = format!("INSERT INTO {} VALUES ({a} + {b}, {c} + {d})", db.table);
        let values = |id| [Value::Int(id), Value::Int(0), Value::Int(0), Value::Int(0)];
        if db.dialect == TxDialect::Postgres {
            raw_execute(&tx, &sql, &values(6), true).await?; // prepared, so that the next one is sent at once
        }
        assert!(send_and_drop(raw_execute(&tx, &sql, &values(id), true)).await);
        match go_on {
            true => run(&tx, &db.insert(5)).await,
            false => Ok(()),
        }
    });
    timeout(Duration::from_secs(10), done)
        .await
        .expect("it waits for an answer that never comes")
}

#[tokio::test]
async fn a_dropped_statement_postgres() {
    let db = db(TxDialect::Postgres, "tx_failed_dropped").await;
    // The server runs it all the same, and the connection goes on.
    dropped(&db, 4, true).await.unwrap();
    assert_eq!(db.saved().await, [3, 4, 5, 6]);
    run(
        &db.beside,
        &format!("DELETE FROM {} WHERE id > 2", db.table),
    )
    .await
    .unwrap();
    // Nobody saw it fail.
    let e = dropped(&db, 1, false).await.unwrap_err();
    assert_eq!(e.kind, LOST);
    assert!(cause(&e).message.contains("dropped"));
    assert!(db.saved().await.is_empty());
    db.close().await;
}

#[tokio::test]
async fn a_dropped_statement_mysql() {
    let db = db(TxDialect::Mysql, "tx_failed_dropped").await;
    for go_on in [true, false] {
        let e = dropped(&db, 4, go_on).await.unwrap_err();
        assert_eq!(e.kind, LOST, "{go_on}");
        assert!(cause(&e).message.contains("dropped"));
        assert!(db.saved().await.is_empty(), "{go_on}");
    }
    db.close().await;
}
