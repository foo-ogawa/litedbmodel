//! A future dropped at any `.await`, and a panic at any step: what the next one to borrow a connection gets, and what
//! the database keeps.
//!
//! The pool holds ONE connection, so the next borrower gets the one the dropped call had, unless that was closed. It
//! must be outside a transaction and without the settings of the call before; no lock may be left; and the pool must
//! have its place back.
//!
//! PostgreSQL and MySQL, behind the `livedb` feature and `LITEDBMODEL_TX_UNWIND=1`.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::{
    create_middleware, for_driver, raw_execute, raw_query, rt, transaction, use_middleware,
    with_ambient_context, with_middleware_scope, ConfigDialect, ConfiguredDriver, ConnectionConfig,
    Driver, ExecutionContext, MysqlDriver, Next, PostgresDriver, SeamResult, SqlFailure, SqlHook,
    TransactionOptions, TxDialect, Value, WireValue,
};
use std::future::{pending, poll_fn, Future};
use std::sync::Arc;
use std::task::Poll;
use std::time::Duration;
use tokio::sync::mpsc::{channel, Sender};
use tokio::time::{sleep, timeout};

const GATE: &str = "LITEDBMODEL_TX_UNWIND";
const TABLE: &str = "dropped_rust";
const SOON: Duration = Duration::from_millis(100);

/// Stops a call at the statement that starts with a word: the statement is sent, and its answer is never taken. What it
/// tells is whether the answer was still on its way.
struct StopAt(&'static str, Sender<bool>);
impl SqlHook for StopAt {
    async fn wrap(
        &self,
        sql: &str,
        params: &[Value],
        next: Next<'_>,
    ) -> Result<SeamResult, SqlFailure> {
        let mut statement = Box::pin(next.run(sql, params));
        if !sql.starts_with(self.0) {
            return statement.await;
        }
        let waits = poll_fn(|cx| Poll::Ready(statement.as_mut().poll(cx).is_pending())).await;
        self.1.send(waits).await.unwrap();
        pending().await
    }
}
/// Drops a call while it waits for the answer to the statement that starts with `word`. An answer can come at once: then
/// the table is emptied, and it is tried again.
async fn drop_at<T, F: Future<Output = T>>(
    watch: &ExecutionContext,
    word: &'static str,
    call: impl Fn() -> F,
) {
    for _ in 0..50 {
        let (stopped, mut told) = channel(1);
        let waited = with_middleware_scope(async {
            use_middleware(&create_middleware(
                Some(StopAt(word, stopped)),
                None::<fn()>,
            ));
            tokio::select! {
                _ = call() => panic!("{word} was never sent"),
                waited = told.recv() => waited.unwrap(),
            }
        });
        if waited.await {
            return;
        }
        raw_execute(watch, &format!("DELETE FROM {TABLE}"), &[], true)
            .await
            .unwrap();
    }
    panic!("the answer to {word} always came at once");
}
async fn drop_soon<T>(f: impl Future<Output = T>) {
    assert!(
        timeout(SOON, f).await.is_err(),
        "it was over before it could be dropped"
    );
}

#[derive(PartialEq, Debug)]
enum Borrowed {
    Same,
    New,
}
use Borrowed::{New, Same};

struct Database {
    dialect: TxDialect,
    /// One connection, and the same one with a `query_timeout`.
    ctx: ExecutionContext,
    limited: ExecutionContext,
    watch: ExecutionContext,
    counts: Box<dyn Fn() -> (usize, usize) + Send + Sync>,
    id: &'static str,
    limit: &'static str,
    sleep: &'static str,
}
impl Database {
    async fn text(&self, ctx: &ExecutionContext, sql: &str) -> Result<String, SqlFailure> {
        let rows = raw_query(ctx, sql, &[]).await?;
        Ok(match rows.first() {
            Some(WireValue::Row(row)) => match &row.entries[0].1 {
                WireValue::Str(s) => s.to_string(),
                WireValue::Int(n) => n.to_string(),
                _ => panic!("{sql}: another type"),
            },
            _ => String::new(),
        })
    }
    async fn inside_a_transaction(&self) -> bool {
        match self.dialect {
            // Refused inside one (1568).
            TxDialect::Mysql => raw_execute(
                &self.ctx,
                "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
                &[],
                true,
            )
            .await
            .is_err(),
            // Refused outside one (25P01).
            _ => raw_execute(&self.ctx, "SAVEPOINT probe", &[], true)
                .await
                .is_ok(),
        }
    }
    /// Runs `step`, then looks at what the next borrower gets. `rows` is what the table then holds; `None` where the
    /// answer to the write never came, and either is right.
    async fn after(
        &self,
        what: &str,
        next: Borrowed,
        rows: Option<&str>,
        step: impl Future<Output = ()>,
    ) {
        let before = self.text(&self.ctx, self.id).await.unwrap();
        step.await;
        let id = self
            .text(&self.ctx, self.id)
            .await
            .unwrap_or_else(|e| panic!("{what}: {}", e.message));
        assert_eq!(
            if id == before { Same } else { New },
            next,
            "{what}: the connection"
        );
        assert!(
            !self.inside_a_transaction().await,
            "{what}: the next borrower is inside a transaction"
        );
        assert_eq!(
            self.text(&self.ctx, self.limit).await.unwrap(),
            "0",
            "{what}: a setting was left"
        );
        assert_eq!(
            (self.counts)(),
            (1, 1),
            "{what}: (connections, idle) of the pool"
        );
        sleep(Duration::from_millis(500)).await; // a statement the server still ran is over now
        let kept = self
            .text(&self.watch, &format!("SELECT count(*) AS n FROM {TABLE}"))
            .await
            .unwrap();
        assert!(
            rows.is_none_or(|rows| rows == kept),
            "{what}: the table holds {kept} rows"
        );
        self.text(
            &self.watch,
            &format!("SELECT n FROM {TABLE} FOR UPDATE NOWAIT"),
        )
        .await
        .unwrap_or_else(|e| panic!("{what}: a lock was left: {}", e.message));
        raw_execute(&self.watch, &format!("DELETE FROM {TABLE}"), &[], true)
            .await
            .unwrap();
    }

    async fn every_step(&self) {
        let (ctx, d, options) = (&self.ctx, self.dialect, &TransactionOptions::default());
        let insert = &format!("INSERT INTO {TABLE} VALUES (1)");
        let write = |tx: ExecutionContext| async move {
            raw_execute(&tx, insert, &[], true).await.map(|_| ())
        };
        let long = |ctx: ExecutionContext| async move {
            raw_query(&ctx, self.sleep, &[]).await.map(|_| ())
        };

        self.after("nothing dropped", Same, Some("1"), async {
            transaction(ctx, d, options, write).await.unwrap()
        })
        .await;
        self.after("waiting for a connection", Same, Some("0"), async {
            let held = tokio::spawn({
                let ctx = ctx.clone();
                async move {
                    transaction(&ctx, d, &TransactionOptions::default(), |_| async {
                        sleep(3 * SOON).await;
                        Ok::<_, SqlFailure>(())
                    })
                    .await
                }
            });
            sleep(SOON / 2).await;
            drop_soon(transaction(ctx, d, options, write)).await;
            held.await.unwrap().unwrap();
        })
        .await;
        self.after(
            "BEGIN",
            New,
            Some("0"),
            drop_at(&self.watch, "BEGIN", || transaction(ctx, d, options, write)),
        )
        .await;
        self.after(
            "between two statements",
            New,
            Some("0"),
            drop_soon(transaction(ctx, d, options, |tx| async move {
                write(tx).await?;
                sleep(10 * SOON).await;
                Ok::<_, SqlFailure>(())
            })),
        )
        .await;
        self.after(
            "a statement of a transaction",
            New,
            Some("0"),
            drop_soon(transaction(ctx, d, options, |tx| async move {
                write(tx.clone()).await?;
                long(tx).await
            })),
        )
        .await;
        self.after("a read", New, Some("0"), drop_soon(long(ctx.clone())))
            .await;
        self.after(
            "a write",
            New,
            None,
            drop_at(&self.watch, "INSERT", || {
                raw_execute(ctx, insert, &[], true)
            }),
        )
        .await;
        self.after(
            "COMMIT",
            New,
            None,
            drop_at(&self.watch, "COMMIT", || {
                transaction(ctx, d, options, write)
            }),
        )
        .await;
        self.after(
            "ROLLBACK",
            New,
            Some("0"),
            drop_at(&self.watch, "ROLLBACK", || {
                transaction(ctx, d, options, |tx| async move {
                    write(tx).await?;
                    Err::<(), _>(SqlFailure::new("undo"))
                })
            }),
        )
        .await;
        let many = match d {
            TxDialect::Mysql => "WITH RECURSIVE s AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM s WHERE n < 1000) SELECT a.n AS id FROM s a, s b",
            _ => "SELECT g::int8 AS id FROM generate_series(1, 1000000) g",
        };
        self.after("receiving rows", New, Some("0"), async {
            assert!(timeout(
                SOON / 10,
                with_ambient_context(ctx, rt::query(many, &rt::READ, &["id"], &[], |_| Ok(())))
            )
            .await
            .is_err());
        })
        .await;
        // The settings of a connection.
        assert_ne!(self.text(&self.limited, self.limit).await.unwrap(), "0");
        self.after(
            "a statement with settings",
            New,
            Some("0"),
            drop_soon(long(self.limited.clone())),
        )
        .await;
        self.after(
            "between two statements, with settings",
            New,
            Some("0"),
            drop_soon(transaction(&self.limited, d, options, |tx| async move {
                write(tx).await?;
                sleep(10 * SOON).await;
                Ok::<_, SqlFailure>(())
            })),
        )
        .await;

        // A panic.
        self.after("a body that panics", New, Some("0"), async {
            let (ctx, insert) = (ctx.clone(), insert.clone());
            let body = tokio::spawn(async move {
                transaction(&ctx, d, &TransactionOptions::default(), |tx| {
                    let insert = &insert;
                    async move {
                        raw_execute(&tx, insert, &[], true).await?;
                        if true {
                            panic!("body")
                        }
                        Ok::<_, SqlFailure>(())
                    }
                })
                .await
            });
            assert!(body.await.is_err());
        })
        .await;
        for (what, inside, next) in [
            ("a row that panics", false, Same),
            ("a row that panics, in a transaction", true, New),
        ] {
            self.after(what, next, Some("0"), async {
                let (ctx, insert) = (ctx.clone(), insert.clone());
                let read = || async {
                    rt::query("SELECT 1 AS id", &rt::READ, &["id"], &[], |_| panic!("row"))
                        .await
                        .map(|_| ())
                        .map_err(|e| SqlFailure::new(e.to_string()))
                };
                let row = tokio::spawn(async move {
                    match inside {
                        false => with_ambient_context(&ctx, read()).await,
                        true => {
                            transaction(&ctx, d, &TransactionOptions::default(), |tx| {
                                let insert = &insert;
                                async move {
                                    raw_execute(&tx, insert, &[], true).await?;
                                    read().await
                                }
                            })
                            .await
                        }
                    }
                });
                assert!(row.await.is_err());
            })
            .await;
        }
        self.after(
            "a context kept after its transaction",
            Same,
            Some("1"),
            async {
                let kept = transaction(ctx, d, options, |tx| async move {
                    write(tx.clone()).await?;
                    Ok::<_, SqlFailure>(tx)
                })
                .await
                .unwrap();
                assert!(self
                    .text(&kept, self.id)
                    .await
                    .unwrap_err()
                    .message
                    .contains("after the transaction function settled"));
            },
        )
        .await;
    }
}

fn config(dialect: ConfigDialect, max_pool: u32) -> ConnectionConfig {
    let my = dialect == ConfigDialect::Mysql;
    let at = |postgres: &str, mysql: &str, p: &str, m: &str| {
        Some(if my {
            common::env(mysql, m)
        } else {
            common::env(postgres, p)
        })
    };
    ConnectionConfig {
        driver: Some(dialect),
        host: at("TEST_DB_HOST", "TEST_MYSQL_HOST", "localhost", "127.0.0.1"),
        port: at("TEST_DB_PORT", "TEST_MYSQL_PORT", "5433", "3307")
            .map(|port| port.parse().unwrap()),
        user: at("TEST_DB_USER", "TEST_MYSQL_USER", "testuser", "testuser"),
        password: at(
            "TEST_DB_PASSWORD",
            "TEST_MYSQL_PASSWORD",
            "testpass",
            "testpass",
        ),
        database: if my {
            Some(common::MYSQL_DB.into())
        } else {
            at("TEST_DB_NAME", "", "testdb", "")
        },
        max_pool: Some(max_pool),
        ..Default::default()
    }
}
fn limited(dialect: ConfigDialect, inner: Arc<dyn Driver>) -> ExecutionContext {
    let settings = ConnectionConfig {
        query_timeout: Some(7000),
        ..config(dialect, 1)
    }
    .resolve();
    for_driver(Arc::new(ConfiguredDriver::new(inner, &settings)))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_step_postgres() {
    common::require_live_db(GATE);
    let connect = |max_pool| {
        Arc::new(
            PostgresDriver::connect_with_config(
                &config(ConfigDialect::Postgres, max_pool).resolve(),
            )
            .unwrap(),
        )
    };
    let (driver, watch) = (connect(1), connect(2));
    watch
        .exec_ddl(&[
            format!("DROP TABLE IF EXISTS {TABLE}"),
            format!("CREATE TABLE {TABLE} (n INT)"),
        ])
        .await
        .unwrap();
    let counted = driver.clone();
    let database = Database {
        dialect: TxDialect::Postgres,
        ctx: for_driver(driver.clone()),
        limited: limited(ConfigDialect::Postgres, driver),
        watch: for_driver(watch.clone()),
        counts: Box::new(move || (counted.total_connections(), counted.idle_connections())),
        id: "SELECT pg_backend_pid() AS id",
        limit: "SELECT current_setting('statement_timeout') AS t",
        sleep: "SELECT 1 AS n FROM pg_sleep(0.4)",
    };
    database.every_step().await;
    watch
        .exec_ddl(&[format!("DROP TABLE {TABLE}")])
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_step_mysql() {
    common::require_live_db(GATE);
    let (driver, watch) = (
        MysqlDriver::connect_with_config(&config(ConfigDialect::Mysql, 1).resolve())
            .await
            .unwrap(),
        MysqlDriver::connect_with_config(&config(ConfigDialect::Mysql, 2).resolve())
            .await
            .unwrap(),
    );
    let (driver, watch) = (Arc::new(driver), Arc::new(watch));
    watch
        .exec_ddl(&[
            format!("DROP TABLE IF EXISTS {TABLE}"),
            format!("CREATE TABLE {TABLE} (n INT)"),
        ])
        .await
        .unwrap();
    let counted = driver.clone();
    let database = Database {
        dialect: TxDialect::Mysql,
        ctx: for_driver(driver.clone()),
        limited: limited(ConfigDialect::Mysql, driver),
        watch: for_driver(watch.clone()),
        counts: Box::new(move || (counted.total_connections(), counted.idle_connections())),
        id: "SELECT CONNECTION_ID() AS id",
        limit: "SELECT @@max_execution_time AS t",
        sleep: "SELECT SLEEP(0.4) AS n",
    };
    database.every_step().await;
    watch
        .exec_ddl(&[format!("DROP TABLE {TABLE}")])
        .await
        .unwrap();
}
