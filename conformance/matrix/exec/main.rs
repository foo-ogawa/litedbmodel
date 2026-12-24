//! Rust の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。
//! 生成コードの呼び出し（`calls.rs`）は、build.ts が手順から書き出す。
#![allow(non_snake_case, non_camel_case_types, dead_code)]

mod mysql;
mod postgres;
mod sqlite;

use litedbmodel_runtime::{
    build_routing_config, create_middleware, for_driver, for_routing, mysql_pool_factory,
    pg_pool_factory, seam_execute, seam_run, sql_failure_of, transaction, use_middleware,
    with_ambient_context, with_middleware_scope, BehaviorError, BoxFuture, ConfigDialect,
    ConnectionConfig, ConnectionRegistry, ConnectionSetup, ConstraintKind, Driver,
    ExecutionContext, Next, ReaderWriterPools, RoutingConfig, SeamResult, SqlFailure, SqlHook,
    SqliteDriver, StatementIntent, StickyOptions, TransactionOptions, TxDialect, Value, WireValue,
    WriteSummary, WriterStickyClock,
};
use serde_json::{json, Map, Value as Json};
use std::sync::{Arc, Mutex};

type Outcome = Result<Json, BehaviorError>;

/// 生成コードが返した値を、型が分かる JSON の形にする。
trait Show {
    fn show(&self) -> Json;
}
impl Show for i64 {
    fn show(&self) -> Json {
        json!({ "i": self.to_string() })
    }
}
impl Show for f64 {
    fn show(&self) -> Json {
        json!({ "f": format!("{self:?}") })
    }
}
impl Show for bool {
    fn show(&self) -> Json {
        json!(self)
    }
}
impl Show for String {
    fn show(&self) -> Json {
        json!(self)
    }
}
impl<T: Show> Show for Option<T> {
    fn show(&self) -> Json {
        self.as_ref().map_or(Json::Null, Show::show)
    }
}
impl<T: Show> Show for Vec<T> {
    fn show(&self) -> Json {
        Json::Array(self.iter().map(Show::show).collect())
    }
}
impl Show for WriteSummary {
    fn show(&self) -> Json {
        object(vec![
            ("changes", self.changes.show()),
            ("lastInsertRowid", self.last_insert_rowid.show()),
        ])
    }
}
fn object(fields: Vec<(&str, Json)>) -> Json {
    json!({ "o": fields.into_iter().map(|(k, v)| (k.to_string(), v)).collect::<Map<_, _>>() })
}
fn done<T: Show>(r: Result<T, BehaviorError>) -> Outcome {
    r.map(|v| v.show())
}
include!("calls.rs");

/// 手で書いた読み取り（query の手順）の結果。列は、整数か文字列。
fn cell(v: &WireValue) -> Json {
    match v {
        WireValue::Str(s) => json!(s),
        WireValue::Int(i) => i.show(),
        WireValue::Row(r) => object(
            r.entries
                .iter()
                .map(|(k, v)| (k.as_ref(), cell(v)))
                .collect(),
        ),
        WireValue::Null => Json::Null,
        _ => json!({ "type": "other" }),
    }
}
fn failure(e: &BehaviorError) -> Json {
    let code = if e.code == "SQL_FAILURE" {
        "SqlFailure"
    } else {
        &e.code
    };
    let mut out = json!({ "code": code, "name": "BehaviorError", "message": e.message });
    if let Some(f) = sql_failure_of(e) {
        out["kind"] = json!(f.kind);
        if let Some(constraint) = f.constraint {
            out["constraint"] = json!(match constraint {
                ConstraintKind::Unique => "unique",
                ConstraintKind::ForeignKey => "foreign_key",
                ConstraintKind::NotNull => "not_null",
                ConstraintKind::Check => "check",
            });
        }
    }
    json!({ "e": out })
}
fn attempt(r: Outcome) -> Json {
    match r {
        Ok(v) => json!({ "v": v }),
        Err(e) => failure(&e),
    }
}
fn intent(write: bool) -> StatementIntent {
    StatementIntent { write, db: None }
}
async fn exec(ctx: &ExecutionContext, sql: &str) -> Result<(), SqlFailure> {
    seam_run(ctx, sql, &[], &intent(true)).await.map(|_| ())
}
async fn rows(ctx: &ExecutionContext, sql: &str) -> Outcome {
    let rows = seam_execute(ctx, sql, &[], &intent(false)).await?;
    Ok(rows.iter().map(cell).collect())
}
fn list(s: &Json) -> &[Json] {
    s.as_array().map(Vec::as_slice).unwrap_or_default()
}

struct Run {
    dialect: &'static str,
    /// 直前のトランザクションの本体に渡された ctx。
    late: Mutex<Option<ExecutionContext>>,
}
impl Run {
    fn call(&self, ctx: &ExecutionContext, s: &Json) -> BoxFuture<'static, Outcome> {
        let n = s["call"].as_u64().unwrap() as usize;
        Box::pin(with_ambient_context(ctx, call(self.dialect, n)))
    }

    /// 手順を流す。本体の最後の呼び出しの失敗は、本体の外へ出す（途中の失敗は、受け止めて続ける）。
    fn steps<'a>(
        &'a self,
        ctx: &'a ExecutionContext,
        steps: &'a [Json],
        in_tx: bool,
    ) -> BoxFuture<'a, (Vec<Json>, Option<BehaviorError>)> {
        Box::pin(async move {
            let mut got = Vec::new();
            for (i, s) in steps.iter().enumerate() {
                let sql = s["sql"].as_str().unwrap_or_default();
                match s["do"].as_str().unwrap() {
                    "sql" => got.push(attempt(
                        exec(ctx, sql)
                            .await
                            .map(|()| Json::Null)
                            .map_err(Into::into),
                    )),
                    "query" => got.push(attempt(rows(ctx, sql).await)),
                    "tx" => got.push(self.tx(ctx, s).await),
                    "watch" => got.push(self.watch(ctx, s).await),
                    "together" => {
                        let calls = list(&s["calls"]).iter();
                        let running: Vec<_> =
                            calls.map(|c| tokio::spawn(self.call(ctx, c))).collect();
                        let mut out = Vec::new();
                        for one in running {
                            out.push(attempt(one.await.expect("task")));
                        }
                        got.push(Json::Array(out));
                    }
                    "after" => {
                        let late = self.late.lock().unwrap().clone();
                        got.push(attempt(
                            self.call(&late.expect("終わったトランザクション"), s).await,
                        ));
                    }
                    _ => {
                        let r = self.call(ctx, s).await;
                        let failed = r.as_ref().err().cloned();
                        got.push(attempt(r));
                        if in_tx && failed.is_some() && i == steps.len() - 1 {
                            return (got, failed);
                        }
                    }
                }
            }
            (got, None)
        })
    }

    /// 通った文の最初の語を書き留める middleware を付けて流す。
    async fn watch(&self, ctx: &ExecutionContext, s: &Json) -> Json {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let watcher = Watcher {
            seen: seen.clone(),
            refuse: s["refuse"].as_str().map(str::to_string),
        };
        let (got, _) = with_middleware_scope(async {
            use_middleware(&create_middleware(Some(watcher), None::<fn()>));
            self.steps(ctx, list(&s["steps"]), false).await
        })
        .await;
        let sees = seen.lock().unwrap().clone();
        json!({ "steps": got, "sees": sees })
    }

    async fn tx(&self, ctx: &ExecutionContext, s: &Json) -> Json {
        let dialect = TxDialect::parse(self.dialect).unwrap();
        let steps = Mutex::new(Vec::new());
        let ctx = match s["connection"].as_str() {
            Some(name) => ctx.with_connection_name(Some(name)),
            None => ctx.clone(),
        };
        let options = TransactionOptions::default();
        let inner = &steps;
        let r = transaction(&ctx, dialect, &options, |t| async move {
            *self.late.lock().unwrap() = Some(t.clone());
            let (got, failed) = self.steps(&t, list(&s["steps"]), true).await;
            *inner.lock().unwrap() = got;
            match failed {
                Some(e) => Err(e),
                None if s["end"] == "rollback" => Err(BehaviorError::new("ROLLBACK", "")),
                None => Ok(()),
            }
        });
        let mut out = match r.await {
            Err(e) if e.code != "ROLLBACK" => failure(&e),
            _ => json!({ "v": null }),
        };
        out["steps"] = Json::Array(steps.into_inner().unwrap());
        out
    }
}

struct Watcher {
    seen: Arc<Mutex<Vec<String>>>,
    refuse: Option<String>,
}
impl SqlHook for Watcher {
    async fn wrap(
        &self,
        sql: &str,
        params: &[Value],
        next: Next<'_>,
    ) -> Result<SeamResult, SqlFailure> {
        let word = sql.split_whitespace().next().unwrap_or_default();
        let word = word.to_uppercase();
        self.seen.lock().unwrap().push(word.clone());
        if self.refuse.as_ref() == Some(&word) {
            return Err(SqlFailure::new("refused"));
        }
        next.run(sql, params).await
    }
}

fn env(k: &str, d: &str) -> String {
    std::env::var(k)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| d.to_string())
}
/// runtime が作る pool。`change` は、つなぐ先を替える。
async fn built(dialect: &str, change: impl FnOnce(&mut ConnectionConfig)) -> Arc<RoutingConfig> {
    let my = dialect == "mysql";
    let at =
        |pg: &str, mysql: &str, dp: &str, dm: &str| if my { env(mysql, dm) } else { env(pg, dp) };
    let mut config = ConnectionConfig {
        driver: Some(if my {
            ConfigDialect::Mysql
        } else {
            ConfigDialect::Postgres
        }),
        host: Some(at(
            "TEST_DB_HOST",
            "TEST_MYSQL_HOST",
            "localhost",
            "127.0.0.1",
        )),
        port: Some(
            at("TEST_DB_PORT", "TEST_MYSQL_PORT", "5433", "3307")
                .parse()
                .unwrap(),
        ),
        user: Some(at(
            "TEST_DB_USER",
            "TEST_MYSQL_USER",
            "testuser",
            "testuser",
        )),
        password: Some(at(
            "TEST_DB_PASSWORD",
            "TEST_MYSQL_PASSWORD",
            "testpass",
            "testpass",
        )),
        database: Some(at("TEST_DB_NAME", "TEST_MYSQL_DB", "testdb", "testdb")),
        ..Default::default()
    };
    change(&mut config);
    let setup = ConnectionSetup {
        name: None,
        config,
        pool_factory: if my {
            &mysql_pool_factory
        } else {
            &pg_pool_factory
        },
        separate_writer: false,
    };
    build_routing_config(vec![setup], StickyOptions::default())
        .await
        .expect("接続")
}
async fn server(dialect: &str, max_pool: Option<u32>) -> ExecutionContext {
    let routing = built(dialect, |c| {
        if max_pool.is_some() {
            c.max_pool = max_pool;
        }
    });
    for_routing(routing.await).expect("接続")
}

const SITES: [&str; 4] = ["dr", "dw", "mr", "mw"];
/// 4 つの DB の 1 つ。SQLite は 1 つずつ別のファイルで、互いに attach する。
async fn site(dialect: &str, name: &str, folder: &str, table: &str) -> Arc<dyn Driver> {
    if dialect != "sqlite" {
        let routing = built(dialect, |c| {
            if dialect == "mysql" {
                c.database = Some(format!("scp_confm_{name}"));
            } else {
                c.search_path = Some(format!("confm_{name}"));
            }
        });
        let routing = routing.await;
        return routing
            .registry
            .pair_for(None)
            .expect("接続")
            .writer
            .clone();
    }
    let driver = Arc::new(SqliteDriver::open(&format!("{folder}/{name}")).expect("接続"));
    let ctx = for_driver(driver.clone());
    let attach = SITES.map(|other| format!("ATTACH '{folder}/{other}' AS confm_{other}"));
    for sql in [table.to_string()].iter().chain(&attach) {
        exec(&ctx, sql)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {}", e.message));
    }
    driver
}
/// 4 つの DB を、既定と main の、読み取り用と書き込み用にする。
async fn routes(dialect: &str, folder: &str, table: &str) -> ExecutionContext {
    let mut pools = Vec::new();
    for name in SITES {
        pools.push(site(dialect, name, folder, table).await);
    }
    let pair = |r: usize, w: usize| ReaderWriterPools::split(pools[r].clone(), pools[w].clone());
    let registry = ConnectionRegistry::from_default(pair(0, 1))
        .add("main", pair(2, 3))
        .build()
        .expect("接続");
    for_routing(Arc::new(RoutingConfig {
        registry,
        sticky: WriterStickyClock::new(StickyOptions::default()),
    }))
    .expect("接続")
}

/// `Cargo.lock` の版。
fn locked(name: &str) -> String {
    let lock = include_str!("../Cargo.lock");
    let at = lock.find(&format!("name = \"{name}\"\n")).unwrap();
    format!("{name} {}", lock[at..].split('"').nth(3).unwrap())
}

fn main() {
    let threads = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio");
    let out = std::env::args().nth(1).unwrap();
    // 手順は入れ子になるので、最初の task から worker の thread で流す。
    threads
        .block_on(threads.spawn(async move { run(&out).await }))
        .expect("実行役");
}

async fn run(out: &str) {
    let plan: Json =
        serde_json::from_str(&std::fs::read_to_string(format!("{out}/plan.json")).unwrap())
            .unwrap();
    let texts = |v: &Json| {
        list(v)
            .iter()
            .map(|s| s.as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    for dialect in ["sqlite", "postgres", "mysql"] {
        let p = &plan[dialect];
        let ctx = if dialect == "sqlite" {
            for_driver(Arc::new(
                SqliteDriver::in_memory(&texts(&p["ddl"]))
                    .unwrap_or_else(|e| panic!("{}", e.message)),
            ))
        } else {
            server(dialect, None).await
        };
        let version = if dialect == "sqlite" {
            "SELECT sqlite_version() AS v"
        } else {
            "SELECT version() AS v"
        };
        let v = rows(&ctx, version)
            .await
            .unwrap_or_else(|e| panic!("{}", e.message));
        let driver = locked(match dialect {
            "sqlite" => "rusqlite",
            "postgres" => "tokio-postgres",
            _ => "sqlx-mysql",
        });
        println!(
            "{}",
            json!({ "dialect": dialect, "driver": driver, "db": v[0]["o"]["v"], "runtime": "rust" })
        );
        for c in list(&p["cases"]) {
            if texts(&c["except"]).iter().any(|l| l == "rust") {
                continue;
            }
            for s in texts(&p["reset"]) {
                exec(&ctx, &s)
                    .await
                    .unwrap_or_else(|e| panic!("{s}: {}", e.message));
            }
            let folder = format!("{out}/rust-sites-{}", c["n"]);
            let own = match c["maxPool"].as_u64() {
                _ if c["routes"] == true => {
                    let _ = std::fs::remove_dir_all(&folder);
                    std::fs::create_dir_all(&folder).unwrap();
                    routes(dialect, &folder, p["site"].as_str().unwrap()).await
                }
                Some(n) if dialect != "sqlite" => server(dialect, Some(n as u32)).await,
                _ => ctx.clone(),
            };
            let run = Run {
                dialect,
                late: Mutex::new(None),
            };
            let (got, _) = run.steps(&own, list(&c["steps"]), false).await;
            println!(
                "{}",
                json!({ "dialect": dialect, "case": c["n"], "got": got })
            );
            drop((run, own));
            let _ = std::fs::remove_dir_all(&folder);
        }
    }
}
