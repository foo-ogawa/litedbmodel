//! The settings of the connections, given to [`DBModel::set_config`] and seen from the database: the logger, and what
//! `writer_config` leaves out. TypeScript, Go, Python and PHP have the same scenarios. On the live PG (:5433) and MySQL
//! (:3307); SQLite is in `connection_settings_sqlite.rs`.
#![cfg(feature = "livedb")]

mod common;

use std::time::{Duration, Instant};

use common::connection_settings::{
    the_logger_gets_each_statement_and_each_failure, transaction, turn,
};
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{ConfigDialect, DBConfig, DBConfigOptions, DBModel};

/// The gate this suite runs behind (declared in `livedb-gates.env`).
const GATE: &str = "LITEDBMODEL_TX_BOUNDARY";

fn config(kind: ConfigDialect) -> DBConfig {
    let (host, port, user, password, database) = match kind {
        ConfigDialect::Sqlite => unreachable!("connection_settings_sqlite.rs"),
        ConfigDialect::Postgres => (
            "TEST_DB_HOST",
            ("TEST_DB_PORT", "5433"),
            "TEST_DB_USER",
            "TEST_DB_PASSWORD",
            common::env("TEST_DB_NAME", "testdb"),
        ),
        ConfigDialect::Mysql => (
            "TEST_MYSQL_HOST",
            ("TEST_MYSQL_PORT", "3307"),
            "TEST_MYSQL_USER",
            "TEST_MYSQL_PASSWORD",
            common::MYSQL_DB.to_string(),
        ),
    };
    common::require_live_db(GATE);
    DBConfig {
        driver: Some(kind),
        host: Some(common::env(host, "127.0.0.1")),
        port: Some(common::env(port.0, port.1).parse().unwrap()),
        user: Some(common::env(user, "testuser")),
        password: Some(common::env(password, "testpass")),
        database,
        ..DBConfig::default()
    }
}

// @verifies FR-041-04, CONF-3-01
#[test]
fn the_logger_gets_each_statement_and_each_failure_postgres() {
    the_logger_gets_each_statement_and_each_failure(config(ConfigDialect::Postgres));
}

// @verifies FR-041-04, CONF-3-01
#[test]
fn the_logger_gets_each_statement_and_each_failure_mysql() {
    the_logger_gets_each_statement_and_each_failure(config(ConfigDialect::Mysql));
}

/// The writer is on `database` (one every server has); `settings` is what a session of it says of its settings.
fn a_setting_the_writer_leaves_out_is_that_of_the_main_configuration(
    kind: ConfigDialect,
    database: &str,
    settings: &str,
    query_time: &str,
) {
    let _turn = turn();
    let main = DBConfig {
        max: Some(1),
        timeout: Some(1),
        query_timeout: Some(7),
        ..config(kind)
    };
    let user = main.user.clone().unwrap();
    let options = DBConfigOptions {
        writer_config: Some(DBConfig {
            database: database.into(),
            ..DBConfig::default()
        }),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(main.clone(), options).expect("set_config");
    let on_writer = |then: &(dyn Fn() + Sync)| {
        Middleware::run(|| {
            transaction(|| {
                let rows = DBModel::query(settings, &[])?;
                then();
                Ok(["db", "usr", "time"].map(|name| rows[0].get::<String>(name).unwrap()))
            })
        })
    };

    let row = on_writer(&|| {
        // The writer has one connection too, and a request waits for it as long.
        let start = Instant::now();
        let second = std::thread::scope(|s| s.spawn(|| on_writer(&|| {}).is_err()).join().unwrap());
        let waited = start.elapsed();
        assert!(second, "a second request on the writer did not fail");
        assert!(
            waited > Duration::from_millis(900) && waited < Duration::from_secs(3),
            "{waited:?}"
        );
    });
    assert_eq!(row.expect("the writer"), [database, &user, query_time]);

    // A query_timeout of 0 in the writer's config is not given.
    let options = DBConfigOptions {
        writer_config: Some(DBConfig {
            database: database.into(),
            query_timeout: Some(0),
            ..DBConfig::default()
        }),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(main, options).expect("set_config");
    assert_eq!(
        on_writer(&|| {}).expect("the writer"),
        [database, &user, query_time]
    );
}

// @verifies FR-041-03, CONF-8
#[test]
fn a_setting_the_writer_leaves_out_is_that_of_the_main_configuration_postgres() {
    a_setting_the_writer_leaves_out_is_that_of_the_main_configuration(
        ConfigDialect::Postgres,
        "postgres",
        "SELECT current_database()::text AS db, current_user::text AS usr, current_setting('statement_timeout') AS time",
        "7s",
    );
}

// @verifies FR-041-03, CONF-8
#[test]
fn a_setting_the_writer_leaves_out_is_that_of_the_main_configuration_mysql() {
    a_setting_the_writer_leaves_out_is_that_of_the_main_configuration(
        ConfigDialect::Mysql,
        "information_schema",
        "SELECT DATABASE() AS db, SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS usr, CAST(@@SESSION.max_execution_time AS CHAR) AS time",
        "7000",
    );
}
