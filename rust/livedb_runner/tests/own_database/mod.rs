//! A database of the test's own, with a table `t (v)`, as the configuration of [`DBModel`].
#![allow(dead_code)] // each suite uses its part

use std::sync::{Mutex, MutexGuard};

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    BehaviorError, ConfigDialect, DBBase, DBConfig, DBConfigOptions, DBModel, Row, Value,
};

pub struct Database {
    config: DBConfig,
    _turn: MutexGuard<'static, ()>,
}

/// The configuration of the process is one: the tests take turns.
static TURN: Mutex<()> = Mutex::new(());

fn env(k: &str, d: &str) -> String {
    let set = std::env::var(k).ok().filter(|s| !s.is_empty());
    set.unwrap_or_else(|| d.to_string())
}

pub fn config(kind: ConfigDialect, database: &str) -> DBConfig {
    let of = |host: &str, port: (&str, &str), user: (&str, &str), password: &str| DBConfig {
        driver: Some(kind),
        host: Some(env(host, "127.0.0.1")),
        port: Some(env(port.0, port.1).parse().unwrap()),
        database: database.into(),
        user: Some(env(user.0, user.1)),
        password: Some(env(password, "testpass")),
        // Where nothing listens, MySQL is tried until the wait ends: the run gate shortens it.
        timeout: env("LITEDBMODEL_ACQUIRE_TIMEOUT_SECS", "").parse().ok(),
        ..DBConfig::default()
    };
    match kind {
        ConfigDialect::Postgres => of(
            "TEST_DB_HOST",
            ("TEST_DB_PORT", "5433"),
            ("TEST_DB_USER", "testuser"),
            "TEST_DB_PASSWORD",
        ),
        ConfigDialect::Mysql => of(
            "TEST_MYSQL_HOST",
            ("TEST_MYSQL_PORT", "3307"),
            ("TEST_MYSQL_ROOT_USER", "root"),
            "TEST_MYSQL_ROOT_PASSWORD",
        ),
        ConfigDialect::Sqlite => {
            let file = format!("{database}-{}.db", std::process::id());
            DBConfig {
                driver: Some(kind),
                database: std::env::temp_dir().join(file).to_str().unwrap().into(),
                ..DBConfig::default()
            }
        }
    }
}

/// The first column of the rows of the last statement, run by itself: on a thread of its own, so the request of the test is
/// not part of it.
fn apart(config: &DBConfig, statements: &[&str]) -> Vec<i64> {
    let work = || {
        let options = DBConfigOptions {
            connection: Some(format!("apart-{}", config.database)),
            ..DBConfigOptions::default()
        };
        let base: DBBase = DBModel::create_db_base(config.clone(), options).unwrap();
        Middleware::run(|| {
            let mut last = Vec::new();
            for statement in statements {
                let done = base.execute(statement, &[]);
                last = done
                    .unwrap_or_else(|e| panic!("{statement}: {}", e.message))
                    .rows;
            }
            last.iter().map(|row| int(row, "v")).collect()
        })
    };
    std::thread::scope(|threads| threads.spawn(work).join().unwrap())
}

pub fn int(row: &Row, column: &str) -> i64 {
    match row.get(column) {
        Ok(Some(Value::Int(n))) => n,
        _ => panic!("{column} is no integer"),
    }
}

pub fn ok<R>(result: Result<R, BehaviorError>) -> R {
    result.unwrap_or_else(|e| panic!("{}", e.message))
}

impl Database {
    /// The database `name`; a statement may run for `query_timeout` seconds.
    pub fn open(kind: ConfigDialect, name: &str, query_timeout: Option<u64>) -> Database {
        let turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
        let own = config(kind, name);
        if kind == ConfigDialect::Sqlite {
            let _ = std::fs::remove_file(&own.database);
        } else {
            assert_eq!(
                env("LITEDBMODEL_LIVEDB", ""),
                "1",
                "set LITEDBMODEL_LIVEDB=1 (see livedb-gates.env)"
            );
            let (admin, force) = match kind {
                ConfigDialect::Postgres => (env("TEST_DB_NAME", "testdb"), " WITH (FORCE)"),
                _ => ("mysql".into(), ""),
            };
            let admin = config(kind, &admin);
            // There has to be a configuration before another base is made.
            DBModel::set_config(admin.clone(), DBConfigOptions::default()).unwrap();
            let drop = format!("DROP DATABASE IF EXISTS {name}{force}");
            apart(&admin, &[&drop, &format!("CREATE DATABASE {name}")]);
        }
        let limited = DBConfig {
            max: Some(6),
            query_timeout,
            ..own.clone()
        };
        DBModel::set_config(limited, DBConfigOptions::default()).unwrap();
        apart(&own, &["CREATE TABLE t (v INTEGER)"]);
        Database {
            config: own,
            _turn: turn,
        }
    }

    /// The first column (`v`) of the rows, as another connection sees them.
    pub fn see(&self, sql: &str) -> Vec<i64> {
        apart(&self.config, &[sql])
    }
}
