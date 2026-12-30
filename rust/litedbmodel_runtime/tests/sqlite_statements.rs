//! SQLite keeps no list of the statements it ran, so what it is sent is what its driver is given.
#![cfg(feature = "livedb")]

use std::sync::{Arc, Mutex};

use litedbmodel_runtime::internal::{ReadSpec, TxConnection, WireValue};
use litedbmodel_runtime::{
    create_middleware, for_driver, use_middleware, with_ambient_context, with_middleware_scope,
    ConfigDialect, DBConfig, DBConfigOptions, DBModel, Driver, LogReceiver, PreparedStatement,
    RunInfo, SqlFailure, SqlHookFn, SqlNext, SqliteDriver, Value,
};

#[path = "../../livedb_runner/src/gen/sqlite.rs"]
#[allow(non_camel_case_types, dead_code, clippy::all)] // generated; linted as in livedb_runner (main.rs)
#[rustfmt::skip]
mod behaviors;

type Statement = (String, Vec<Value>);

struct Sent<'a>(&'a SqliteDriver, Mutex<Vec<Statement>>);

struct Prepared<'a> {
    of: &'a Sent<'a>,
    sql: String,
    own: Box<dyn PreparedStatement + 'a>,
}

impl Prepared<'_> {
    fn given(&self, params: &[Value]) {
        let statement = (self.sql.clone(), params.to_vec());
        self.of.1.lock().unwrap().push(statement);
    }
}

impl Driver for Sent<'_> {
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        Box::new(Prepared {
            of: self,
            sql: sql.to_string(),
            own: self.0.prepare(sql),
        })
    }
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        self.0.begin_tx()
    }
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        self.0.acquire_tx()
    }
}

impl PreparedStatement for Prepared<'_> {
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.given(params);
        self.own.all(params)
    }
    fn all_read(
        &mut self,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.given(params);
        self.own.all_read(params, read)
    }
    fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.given(params);
        self.own.run(params)
    }
}

#[derive(Default)]
struct Log(Mutex<String>);

impl LogReceiver for Log {
    fn debug(&self, message: &str, args: &[&dyn std::fmt::Debug]) {
        let line = format!("{message} {args:?}\n");
        self.0.lock().unwrap().push_str(&line);
    }
    fn info(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn warn(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn error(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
}

// @verifies FR-022-03
#[test]
fn the_statement_a_hook_and_the_logger_are_given_is_the_one_sqlite_gets() {
    let schema = "CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)";
    let own = SqliteDriver::in_memory(&[schema.to_string()]).expect("sqlite");
    let driver = Sent(&own, Mutex::default());
    let log = Arc::new(Log::default());
    let config = DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: ":memory:".to_string(),
        ..DBConfig::default()
    };
    let options = DBConfigOptions {
        logger: Some(log.clone()),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(config, options).expect("config");
    let hooked = Arc::new(Mutex::new((String::new(), Vec::new())));
    let seen = hooked.clone();
    with_middleware_scope(|| {
        let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            *seen.lock().unwrap() = (sql.to_string(), params.to_vec());
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        let posts = || behaviors::posts(1).map(drop);
        let by_ids = || behaviors::postsByIds(vec![10, 11]).map(drop);
        for call in [&posts as &dyn Fn() -> _, &by_ids] {
            driver.1.lock().unwrap().clear();
            log.0.lock().unwrap().clear();
            let done: Result<(), _> = with_ambient_context(&for_driver(&driver), call);
            done.unwrap_or_else(|e| panic!("{}", e.message));
            let (sql, params) = hooked.lock().unwrap().clone();
            assert_eq!(params.len(), 1);
            assert_eq!(*driver.1.lock().unwrap(), [(sql.clone(), params.clone())]);
            let logged = log.0.lock().unwrap().clone();
            assert!(
                logged.contains(&format!("SQL: {sql} {params:?}\n")),
                "{logged}"
            );
        }
    });
}
