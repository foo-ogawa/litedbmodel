//! Rust の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。
//! 生成コードの呼び出し（`calls.rs`）は、build.ts が手順から書き出す。
#![allow(non_snake_case, non_camel_case_types, dead_code)]

mod mysql;
mod postgres;
mod sqlite;

use litedbmodel_runtime::{
    build_routing_config, for_driver, for_routing, mysql_pool_factory, pg_pool_factory,
    seam_execute, seam_run, transaction, with_ambient_context, BehaviorError, ConfigDialect,
    ConnectionConfig, ConnectionSetup, ExecutionContext, SqlFailure, SqliteDriver, StatementIntent,
    StickyOptions, TransactionOptions, TxDialect, WireValue,
};
use serde_json::{json, Map, Value as Json};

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
    json!({ "e": { "code": e.code, "name": "BehaviorError", "message": e.message } })
}
fn sql_failure(e: &SqlFailure) -> Json {
    json!({ "e": { "code": "SqlFailure", "name": "SqlFailure", "kind": e.kind, "message": e.message } })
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

/// 手順を流す。本体の最後の呼び出しの失敗は、本体の外へ出す（途中の失敗は、受け止めて続ける）。
fn steps(
    dialect: &str,
    ctx: &ExecutionContext,
    list: &[Json],
    in_tx: bool,
) -> (Vec<Json>, Option<BehaviorError>) {
    let mut got = Vec::new();
    for (i, s) in list.iter().enumerate() {
        let sql = s["sql"].as_str().unwrap_or_default();
        match s["do"].as_str().unwrap() {
            "sql" => got.push(match seam_run(ctx, sql, &[], &intent(true)) {
                Ok(_) => json!({ "v": null }),
                Err(e) => sql_failure(&e),
            }),
            "query" => got.push(match seam_execute(ctx, sql, &[], &intent(false)) {
                Ok(rows) => json!({ "v": rows.iter().map(cell).collect::<Vec<_>>() }),
                Err(e) => sql_failure(&e),
            }),
            "tx" => got.push(tx(dialect, ctx, s)),
            _ => {
                let r = with_ambient_context(ctx, || {
                    call(dialect, s["call"].as_u64().unwrap() as usize)
                });
                let failed = r.as_ref().err().cloned();
                got.push(attempt(r));
                if in_tx && failed.is_some() && i == list.len() - 1 {
                    return (got, failed);
                }
            }
        }
    }
    (got, None)
}

fn tx(dialect: &str, ctx: &ExecutionContext, s: &Json) -> Json {
    let kind = match dialect {
        "postgres" => TxDialect::Postgres,
        "mysql" => TxDialect::Mysql,
        _ => TxDialect::Sqlite,
    };
    let inner = std::cell::RefCell::new((Vec::new(), None));
    let rollback = s["end"] == "rollback";
    let stop = |message: &str| SqlFailure {
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: message.into(),
    };
    let r = transaction(ctx, kind, &TransactionOptions::default(), |t| {
        let out = steps(dialect, t, s["steps"].as_array().unwrap(), true);
        let failed = out.1.clone();
        *inner.borrow_mut() = out;
        match failed {
            Some(e) => Err(stop(&e.message)),
            None if rollback => Err(stop("rollback")),
            None => Ok(()),
        }
    });
    let (got, failed) = inner.into_inner();
    let mut out = match (r, failed) {
        (Ok(()), _) => json!({ "v": null }),
        (Err(_), Some(e)) => failure(&e),
        (Err(e), None) if rollback && e.message == "rollback" => json!({ "v": null }),
        (Err(e), None) => sql_failure(&e),
    };
    out["steps"] = Json::Array(got);
    out
}

fn env(k: &str, d: &str) -> String {
    std::env::var(k)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| d.to_string())
}
fn server<R>(dialect: &str, max_pool: Option<usize>, f: impl FnOnce(&ExecutionContext) -> R) -> R {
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
    if let Some(n) = max_pool {
        config.max_pool = Some(n.try_into().unwrap());
    }
    let (pg, mysql) = (pg_pool_factory(), mysql_pool_factory());
    let setup = ConnectionSetup {
        name: None,
        config,
        pool_factory: if my { &mysql } else { &pg },
        separate_writer: false,
    };
    let handle = build_routing_config(vec![setup], StickyOptions::default()).expect("接続");
    f(&for_routing(handle.routing()).expect("接続"))
}

/// `Cargo.lock` の版。
fn locked(name: &str) -> String {
    let lock = include_str!("../Cargo.lock");
    let at = lock.find(&format!("name = \"{name}\"\n")).unwrap();
    format!("{name} {}", lock[at..].split('"').nth(3).unwrap())
}

fn main() {
    let out = std::env::args().nth(1).unwrap();
    let plan: Json =
        serde_json::from_str(&std::fs::read_to_string(format!("{out}/plan.json")).unwrap())
            .unwrap();
    let texts = |v: &Json| {
        v.as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    for dialect in ["sqlite", "postgres", "mysql"] {
        let p = &plan[dialect];
        let run = |ctx: &ExecutionContext| {
            let version = if dialect == "sqlite" {
                "SELECT sqlite_version() AS v"
            } else {
                "SELECT version() AS v"
            };
            let v = seam_execute(ctx, version, &[], &intent(false)).unwrap();
            let driver = locked(match dialect {
                "sqlite" => "rusqlite",
                "postgres" => "tokio-postgres",
                _ => "sqlx-mysql",
            });
            println!(
                "{}",
                json!({ "dialect": dialect, "driver": driver, "db": cell(&v[0])["o"]["v"], "runtime": "rust" })
            );
            for c in p["cases"].as_array().unwrap() {
                if texts(&c["except"]).iter().any(|l| l == "rust") {
                    continue;
                }
                for s in texts(&p["reset"]) {
                    seam_run(ctx, &s, &[], &intent(true))
                        .unwrap_or_else(|e| panic!("{s}: {}", e.message));
                }
                let list = c["steps"].as_array().unwrap();
                let got = match c["maxPool"].as_u64() {
                    Some(n) if dialect != "sqlite" => server(dialect, Some(n as usize), |own| {
                        steps(dialect, own, list, false).0
                    }),
                    _ => steps(dialect, ctx, list, false).0,
                };
                println!(
                    "{}",
                    json!({ "dialect": dialect, "case": c["n"], "got": got })
                );
            }
        };
        if dialect == "sqlite" {
            let driver = SqliteDriver::in_memory(&texts(&p["ddl"]))
                .unwrap_or_else(|e| panic!("{}", e.message));
            run(&for_driver(&driver));
        } else {
            server(dialect, None, run);
        }
    }
}
