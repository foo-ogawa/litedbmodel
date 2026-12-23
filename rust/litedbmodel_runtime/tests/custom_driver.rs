//! Generated code on a database client of your own: the SQL that reaches it is in the form its database takes.

#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/create.rs"]
mod create;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/lookup.rs"]
mod lookup;

use litedbmodel_runtime::{
    create_middleware, for_driver, raw_query, transaction, use_middleware, with_ambient_context,
    with_middleware_scope, BoxFuture, Connection, Driver, Next, RunInfo, SeamResult, SqlFailure,
    SqlHook, TransactionOptions, TxDialect, Value, WireValue,
};
use std::sync::{Arc, Mutex};

/// Keeps the SQL it is given, and has no rows.
#[derive(Clone)]
struct Mine {
    dialect: &'static str,
    seen: Arc<Mutex<Vec<String>>>,
}
impl Driver for Mine {
    fn dialect(&self) -> &'static str {
        self.dialect
    }
    fn acquire(&self) -> BoxFuture<'_, Result<Box<dyn Connection>, SqlFailure>> {
        Box::pin(async { Ok(Box::new(self.clone()) as Box<dyn Connection>) })
    }
}
impl Connection for Mine {
    fn execute<'a>(
        &'a mut self,
        sql: &'a str,
        _: &'a [Value],
    ) -> BoxFuture<'a, Result<Vec<WireValue>, SqlFailure>> {
        self.seen.lock().unwrap().push(sql.to_string());
        Box::pin(async { Ok(Vec::new()) })
    }
    fn run<'a>(
        &'a mut self,
        sql: &'a str,
        _: &'a [Value],
    ) -> BoxFuture<'a, Result<RunInfo, SqlFailure>> {
        self.seen.lock().unwrap().push(sql.to_string());
        Box::pin(async {
            Ok(RunInfo {
                changes: 1,
                last_insert_rowid: 0,
            })
        })
    }
    fn discard(self: Box<Self>) {}
}

struct Pass;
impl SqlHook for Pass {
    async fn wrap(
        &self,
        sql: &str,
        params: &[Value],
        next: Next<'_>,
    ) -> Result<SeamResult, SqlFailure> {
        next.run(sql, params).await
    }
}

#[tokio::test]
async fn the_placeholders_are_those_of_its_database() {
    for (dialect, tx, first) in [
        ("postgres", TxDialect::Postgres, "$1"),
        ("mysql", TxDialect::Mysql, "?"),
        ("sqlite", TxDialect::Sqlite, "?"),
    ] {
        for watched in [false, true] {
            let seen = Arc::new(Mutex::new(Vec::new()));
            let ctx = for_driver(Arc::new(Mine {
                dialect,
                seen: seen.clone(),
            }));
            with_middleware_scope(async {
                if watched {
                    use_middleware(&create_middleware(Some(Pass), None::<fn()>));
                }
                let found = with_ambient_context(&ctx, lookup::findUnique("a@x".into()));
                assert!(found.await.unwrap().is_none());
                transaction(&ctx, tx, &TransactionOptions::default(), |_| {
                    create::create("a@x".into(), None)
                })
                .await
                .unwrap();
                // One of your own is sent as you wrote it.
                raw_query(&ctx, "SELECT 'a' ? 'b'", &[]).await.unwrap();
            })
            .await;
            let seen = seen.lock().unwrap();
            let [read, _, write, _, own] = &seen[..] else {
                panic!("{seen:?}")
            };
            for generated in [read, write] {
                assert!(
                    generated.contains(first),
                    "{dialect} {watched}: {generated}"
                );
                assert_eq!(generated.contains('?'), first == "?", "{generated}");
            }
            assert_eq!(own, "SELECT 'a' ? 'b'", "{dialect} {watched}");
        }
    }
}
