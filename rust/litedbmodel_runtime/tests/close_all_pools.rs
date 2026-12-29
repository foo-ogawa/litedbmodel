//! `close_all_pools()` on SQLite.

#![cfg(feature = "livedb")]

use litedbmodel_runtime::internal::execute_sql;
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    close_all_pools, ConfigDialect, DBConfig, DBConfigOptions, DBModel, TransactionOptions,
};

fn config(database: &std::path::Path) -> DBConfig {
    DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: database.to_string_lossy().into_owned(),
        ..DBConfig::default()
    }
}

fn select_one() -> Result<(), String> {
    Middleware::run(|| {
        execute_sql("SELECT COUNT(*) FROM t", vec![], "", "", 0, 0, None)
            .map(drop)
            .map_err(|e| e.message)
    })
}

// @verifies CONF-4-01, CONF-4, FR-041-01
#[test]
fn close_all_pools_closes_the_sqlite_databases() {
    // In WAL mode SQLite removes the -wal file when the last connection of the database closes.
    let dir = std::env::temp_dir().join(format!("litedbmodel-close-all-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let files = [dir.join("default.db"), dir.join("second.db")];
    for file in &files {
        let seed = rusqlite::Connection::open(file).unwrap();
        seed.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT)")
            .unwrap();
    }
    let wal = |file: &std::path::Path| file.with_extension("db-wal");
    DBModel::set_config(config(&files[0]), DBConfigOptions::default()).unwrap();
    let second = DBModel::create_db_base(
        config(&files[1]),
        DBConfigOptions {
            connection: Some("second".into()),
            ..DBConfigOptions::default()
        },
    )
    .unwrap();
    select_one().unwrap();
    second
        .transaction(
            || second.query("SELECT COUNT(*) FROM t", &[]).map(drop),
            TransactionOptions::default(),
        )
        .unwrap();
    for file in &files {
        assert!(wal(file).exists(), "{file:?} is not open");
    }

    close_all_pools();
    for file in &files {
        assert!(!wal(file).exists(), "{file:?} is still open");
    }
    let failure = select_one().unwrap_err();
    assert!(failure.contains("no database configured"), "{failure}");
    close_all_pools();

    DBModel::set_config(config(&files[0]), DBConfigOptions::default()).unwrap();
    select_one().unwrap();
    close_all_pools();
    std::fs::remove_dir_all(&dir).unwrap();
}
