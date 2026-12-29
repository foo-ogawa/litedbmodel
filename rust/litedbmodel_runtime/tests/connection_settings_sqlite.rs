//! The settings of [`DBModel::set_config`] on files of SQLite: the logger (`common/connection_settings.rs`), and what the
//! writer leaves out.
#![cfg(feature = "livedb")]

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use common::connection_settings::{
    execute, the_logger_gets_each_statement_and_each_failure, transaction, turn,
};
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    create_middleware, use_middleware, with_middleware_scope, ConfigDialect, DBConfig,
    DBConfigOptions, DBModel, LogReceiver, RunInfo, SeamResult, SqlHookFn, SqlNext, Value,
};

// @verifies FR-041-04, CONF-3-01
#[test]
fn the_logger_gets_each_statement_and_each_failure_sqlite() {
    let file = format!("lm-settings-{}.db", std::process::id());
    let path = std::env::temp_dir().join(file);
    let _ = std::fs::remove_file(&path);
    the_logger_gets_each_statement_and_each_failure(DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: path.to_str().unwrap().into(),
        ..DBConfig::default()
    });
    let _ = std::fs::remove_file(&path);
}

/// The main configuration takes `max` connections and waits a second; the writer, another file, leaves both out. How a
/// second request ends while a first one holds a connection of the writer, and after how long.
fn a_second_request_on_the_writer(max: u32) -> (bool, Duration) {
    let path = |name: &str| {
        let file = format!("lm-settings-{name}-{}.db", std::process::id());
        std::env::temp_dir()
            .join(file)
            .to_str()
            .unwrap()
            .to_string()
    };
    let config = |name: &str| DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: path(name),
        ..DBConfig::default()
    };
    let main = DBConfig {
        max: Some(max),
        timeout: Some(1),
        ..config("main")
    };
    let options = DBConfigOptions {
        writer_config: Some(config("writer")),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(main, options).expect("set_config");
    let ended = Middleware::run(|| {
        transaction(|| {
            let start = Instant::now();
            let request = || Middleware::run(|| transaction(|| execute("SELECT 1"))).is_ok();
            let ran = std::thread::scope(|s| s.spawn(request).join().unwrap());
            Ok((ran, start.elapsed()))
        })
    });
    for name in ["main", "writer"] {
        let _ = std::fs::remove_file(path(name));
    }
    ended.expect("the first request")
}

// @verifies FR-041-03, FR-041-05, FR-041-06
#[test]
fn a_request_waits_for_the_connections_of_the_writer_as_the_main_configuration_says_sqlite() {
    let _turn = turn();
    let (ran, waited) = a_second_request_on_the_writer(1);
    assert!(!ran, "a second request got a connection");
    assert!(
        waited > Duration::from_millis(900) && waited < Duration::from_secs(3),
        "{waited:?}"
    );
    assert!(a_second_request_on_the_writer(2).0, "with two connections");
}

/// How many connections to a file of SQLite the process has open a second after a request, when an unused one stays open
/// for `idle` milliseconds.
#[cfg(target_os = "linux")]
fn open_a_second_after_a_request(idle: u64) -> usize {
    let file = format!("lm-settings-idle-{}.db", std::process::id());
    let path = std::env::temp_dir().join(file);
    let config = DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: path.to_str().unwrap().into(),
        idle_timeout_millis: Some(idle),
        ..DBConfig::default()
    };
    let opened = || {
        let fds = std::fs::read_dir("/proc/self/fd").unwrap();
        let names = fds.filter_map(|fd| std::fs::read_link(fd.ok()?.path()).ok());
        names.filter(|name| *name == path).count()
    };
    DBModel::set_config(config, DBConfigOptions::default()).expect("set_config");
    Middleware::run(|| execute("SELECT 1")).expect("the request");
    assert_eq!(opened(), 1);
    std::thread::sleep(Duration::from_secs(1));
    let left = opened();
    let _ = std::fs::remove_file(&path);
    left
}

// @verifies FR-041-07
#[cfg(target_os = "linux")]
#[test]
fn a_connection_not_used_for_the_time_that_is_set_is_closed_sqlite() {
    let _turn = turn();
    assert_eq!(open_a_second_after_a_request(100), 0);
    assert_eq!(open_a_second_after_a_request(60_000), 1);
}

/// Keeps the statements a logger gets.
#[derive(Default)]
struct Sent(std::sync::Mutex<Vec<String>>);

impl LogReceiver for Sent {
    fn debug(&self, message: &str, _: &[&dyn std::fmt::Debug]) {
        if let Some(statement) = message.strip_prefix("SQL: ") {
            self.0.lock().unwrap().push(statement.into());
        }
    }
    fn info(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn warn(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn error(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
}

// The logger of set_config reports the statements as they are sent to the database, whatever a middleware makes of them.
// @verifies CONF-3, CONF-3-1, MW-1-1, FR-022-03
#[test]
fn the_logger_reports_the_statements_sent_to_the_database_sqlite() {
    let _turn = turn();
    let file = format!("lm-sent-{}.db", std::process::id());
    let path = std::env::temp_dir().join(file);
    let _ = std::fs::remove_file(&path);
    let config = DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: path.to_str().unwrap().into(),
        ..DBConfig::default()
    };
    let insert = "INSERT INTO t (v) VALUES (1)";
    for (passes_commit, rewrite, sent) in [
        (false, "", ["BEGIN", insert, "ROLLBACK"].map(String::from)),
        (
            true,
            " /* mine */",
            ["BEGIN", insert, "COMMIT"].map(|sql| format!("{sql} /* mine */")),
        ),
    ] {
        let log = Arc::new(Sent::default());
        let options = DBConfigOptions {
            logger: Some(log.clone()),
            ..DBConfigOptions::default()
        };
        DBModel::set_config(config.clone(), options).expect("set_config");
        Middleware::run(|| execute("CREATE TABLE IF NOT EXISTS t (v INT)")).expect("table");
        log.0.lock().unwrap().clear();
        let done = Middleware::run(|| {
            with_middleware_scope(|| {
                let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
                    if sql == "COMMIT" && !passes_commit {
                        return Ok(SeamResult::Run(RunInfo {
                            changes: 0,
                            last_insert_rowid: 0,
                        }));
                    }
                    next(&format!("{sql}{rewrite}"), params)
                });
                use_middleware(&create_middleware(Some(hook), None::<fn()>));
                transaction(|| execute(insert))
            })
        });
        match done {
            Ok(()) => assert!(passes_commit),
            Err(e) => assert!(
                !passes_commit && e.message.contains("did not pass 'COMMIT' on"),
                "{}",
                e.message
            ),
        }
        assert_eq!(*log.0.lock().unwrap(), sent);
    }
    DBModel::set_config(config, DBConfigOptions::default()).expect("set_config");
    let _ = std::fs::remove_file(&path);
}
