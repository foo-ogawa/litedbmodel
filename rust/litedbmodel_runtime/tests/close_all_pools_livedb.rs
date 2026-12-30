//! `close_all_pools()` on PostgreSQL and MySQL: the server no longer has the sessions of the library.

#![cfg(feature = "livedb")]

use std::sync::Mutex;

use litedbmodel_runtime::internal::{execute_sql, StatementIntent};
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    close_all_pools, for_driver, ConfigDialect, DBConfig, DBConfigOptions, DBModel, Driver,
    MysqlDriver, PostgresDriver, TransactionOptions,
};

mod common;
use common::{
    env, first_i64, mysql_url, pg_conn_string, require_live_db, scoped_execute, MYSQL_DB,
};

const GATE: &str = "LITEDBMODEL_TX_ISOLATION";

/// The configuration is the process's: one test at a time.
static SERIAL: Mutex<()> = Mutex::new(());

fn one(sql: &str) -> i64 {
    first_i64(
        &execute_sql(sql, vec![], "", "", 0, 0, None).unwrap_or_else(|e| panic!("{}", e.message)),
    )
}

fn closes_the_sessions(config: DBConfig, id_sql: &str, count_sql: &str, probe: &dyn Driver) {
    DBModel::set_config(config.clone(), DBConfigOptions::default()).unwrap();
    DBModel::create_db_base(
        config.clone(),
        DBConfigOptions {
            connection: Some("second".into()),
            ..DBConfigOptions::default()
        },
    )
    .unwrap();
    let ids = [
        Middleware::run(|| one(id_sql)),
        DBModel::transaction_on(
            Some("second"),
            || Ok(one(id_sql)),
            TransactionOptions::default(),
        )
        .unwrap(),
    ];
    let probe = for_driver(probe);
    let sessions = |id: i64| {
        let sql = format!("{count_sql} {id}");
        first_i64(&scoped_execute(&probe, &sql, &[], &StatementIntent::read()).expect("probe"))
    };
    for id in ids {
        assert_eq!(sessions(id), 1, "session {id}");
    }

    close_all_pools();
    for id in ids {
        // The server ends a session a moment after the client closes it.
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while sessions(id) != 0 && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(sessions(id), 0, "session {id} is still open");
    }
    let failure = Middleware::run(|| {
        execute_sql("SELECT 1", vec![], "", "", 0, 0, None)
            .map(drop)
            .unwrap_err()
            .message
    });
    assert!(failure.contains("no database configured"), "{failure}");

    DBModel::set_config(config, DBConfigOptions::default()).unwrap();
    assert_eq!(Middleware::run(|| one("SELECT 1")), 1);
    close_all_pools();
}

// @verifies CONF-4-01, CONF-4, FR-041-01
#[test]
fn close_all_pools_ends_the_postgres_sessions() {
    require_live_db(GATE);
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let config = DBConfig {
        driver: Some(ConfigDialect::Postgres),
        host: Some(env("TEST_DB_HOST", "localhost")),
        port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
        database: env("TEST_DB_NAME", "testdb"),
        user: Some(env("TEST_DB_USER", "testuser")),
        password: Some(env("TEST_DB_PASSWORD", "testpass")),
        ..DBConfig::default()
    };
    closes_the_sessions(
        config,
        "SELECT pg_backend_pid()",
        "SELECT COUNT(*) FROM pg_stat_activity WHERE pid =",
        &PostgresDriver::connect(&pg_conn_string()).expect("probe"),
    );
}

// @verifies CONF-4-01, CONF-4, FR-041-01
#[test]
fn close_all_pools_ends_the_mysql_sessions() {
    require_live_db(GATE);
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let config = DBConfig {
        driver: Some(ConfigDialect::Mysql),
        host: Some(env("TEST_MYSQL_HOST", "127.0.0.1")),
        port: Some(env("TEST_MYSQL_PORT", "3307").parse().unwrap()),
        database: MYSQL_DB.to_string(),
        user: Some(env("TEST_MYSQL_USER", "testuser")),
        password: Some(env("TEST_MYSQL_PASSWORD", "testpass")),
        ..DBConfig::default()
    };
    closes_the_sessions(
        config,
        "SELECT CONNECTION_ID()",
        "SELECT COUNT(*) FROM information_schema.processlist WHERE id =",
        &MysqlDriver::connect(&mysql_url()).expect("probe"),
    );
}
