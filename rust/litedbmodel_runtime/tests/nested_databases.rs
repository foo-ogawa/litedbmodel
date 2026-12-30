//! Inside a transaction of one database, a transaction of another opens on that one and ends by itself; one of a database that
//! has a transaction open joins it. On SQLite files.

#![cfg(feature = "livedb")]

use litedbmodel_runtime::internal::{execute_sql, write_sql, WireRow, WireValue};
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    BehaviorError, ConfigDialect, DBBase, DBConfig, DBConfigOptions, DBModel, TransactionOptions,
};

const TBL: &str = "scp_nested_rust";

fn sqlite(name: &str) -> DBConfig {
    let path = std::env::temp_dir().join(format!("scp-nested-{}-{name}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: path.to_str().unwrap().into(),
        ..DBConfig::default()
    }
}

fn opts(db: Option<&str>) -> Option<WireRow> {
    db.map(|name| WireRow {
        entries: vec![
            ("db".into(), WireValue::Str(name.to_string().into())),
            ("parts".into(), WireValue::Null),
            ("guard".into(), WireValue::Null),
            ("cast".into(), WireValue::Null),
        ],
    })
}

fn write(db: Option<&str>, sql: &str) -> Result<i64, BehaviorError> {
    write_sql(sql, vec![], "", "", 0, 0, opts(db))
}

fn insert(db: Option<&str>, id: i64) -> Result<i64, BehaviorError> {
    write(db, &format!("INSERT INTO {TBL} (id) VALUES ({id})"))
}

fn ids(db: Option<&str>) -> Vec<i64> {
    ints(db, &format!("SELECT id FROM {TBL} ORDER BY id"))
}

type Work<'a> = &'a dyn Fn() -> Result<(), BehaviorError>;

fn empty_table(on: &dyn Fn(Work), db: Option<&str>) {
    on(&|| {
        write(db, &format!("DROP TABLE IF EXISTS {TBL}"))?;
        write(db, &format!("CREATE TABLE {TBL} (id INTEGER PRIMARY KEY)"))?;
        Ok(())
    });
}

fn failure(message: &str) -> BehaviorError {
    BehaviorError::new("TEST", message)
}

/// The one integer column of the rows of `sql`.
fn ints(db: Option<&str>, sql: &str) -> Vec<i64> {
    let rows = execute_sql(sql, vec![], "", "", 0, 0, opts(db)).expect("read");
    rows.iter()
        .map(|row| match row {
            WireValue::Row(r) => match r.entries[0].1 {
                WireValue::Int(n) => n,
                _ => panic!("an integer"),
            },
            _ => panic!("a row"),
        })
        .collect()
}

/// The configuration of the process is one: the tests take turns.
static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

// In the transaction open on its database; outside any when there is none, where a write is refused.
// @verifies MDB-1-01, GEN-6, TX-9, FR-037-01
#[test]
fn a_statement_in_a_transaction_of_another_database_runs_on_its_own_sqlite() {
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    DBModel::set_config(sqlite("own"), DBConfigOptions::default()).unwrap();
    let [a, b]: [DBBase; 2] = ["a", "b"].map(|name| {
        let options = DBConfigOptions {
            connection: Some(name.into()),
            ..DBConfigOptions::default()
        };
        DBModel::create_db_base(sqlite(&format!("own-{name}")), options).unwrap()
    });
    let plain = TransactionOptions::default;
    empty_table(&|f| DBModel::transaction(f, plain()).unwrap(), None);
    empty_table(&|f| a.transaction(f, plain()).unwrap(), Some("a"));
    empty_table(&|f| b.transaction(f, plain()).unwrap(), Some("b"));
    DBModel::transaction(|| insert(None, 1), plain()).unwrap();
    b.transaction(|| insert(Some("b"), 2), plain()).unwrap();
    let all = || (ids(None), ids(Some("a")), ids(Some("b")));
    Middleware::run(|| {
        a.transaction(
            || {
                assert_eq!(all(), (vec![1], vec![], vec![2]));
                for db in [None, Some("b")] {
                    let refused = insert(db, 9).unwrap_err().message;
                    assert!(
                        refused.contains("requires a transaction"),
                        "{db:?}: {refused}"
                    );
                }
                insert(Some("a"), 9)
            },
            plain(),
        )
        .unwrap();
        DBModel::transaction(|| a.transaction(|| insert(None, 9), plain()), plain()).unwrap();
        assert_eq!(all(), (vec![1, 9], vec![9], vec![2]));
    });
}

// @verifies MDB-1-01, TX-10-2, GEN-6
#[test]
fn the_transactions_of_two_databases_nest() {
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    DBModel::set_config(sqlite("nest"), DBConfigOptions::default()).unwrap();
    let [a, b]: [DBBase; 2] = ["a", "b"].map(|name| {
        let options = DBConfigOptions {
            connection: Some(name.into()),
            ..DBConfigOptions::default()
        };
        DBModel::create_db_base(sqlite(name), options).unwrap()
    });
    let plain = TransactionOptions::default;
    empty_table(&|f| DBModel::transaction(f, plain()).unwrap(), None);
    empty_table(&|f| a.transaction(f, plain()).unwrap(), Some("a"));
    empty_table(&|f| b.transaction(f, plain()).unwrap(), Some("b"));
    let all = || (ids(None), ids(Some("a")), ids(Some("b")));
    Middleware::run(|| {
        a.transaction(
            || {
                insert(Some("a"), 1)?;
                b.transaction(
                    || {
                        insert(Some("b"), 2)?;
                        insert(Some("a"), 3)
                    },
                    plain(),
                )?;
                insert(Some("a"), 4)
            },
            plain(),
        )
        .unwrap();
        assert_eq!(all(), (vec![], vec![1, 3, 4], vec![2]));

        let undone = a.transaction(
            || {
                insert(Some("a"), 11)?;
                b.transaction(|| insert(Some("b"), 12), plain())?;
                Err::<(), _>(failure("undo"))
            },
            plain(),
        );
        assert_eq!(undone.unwrap_err().message, "undo");
        assert_eq!(all(), (vec![], vec![1, 3, 4], vec![2, 12]));

        let again = || {
            insert(Some("a"), 5)?;
            insert(Some("b"), 6)
        };
        a.transaction(
            || b.transaction(|| a.transaction(again, plain()), plain()),
            plain(),
        )
        .unwrap();
        assert_eq!(all(), (vec![], vec![1, 3, 4, 5], vec![2, 6, 12]));

        a.transaction(
            || DBModel::transaction(|| insert(None, 7), plain()),
            plain(),
        )
        .unwrap();
        assert_eq!(all(), (vec![7], vec![1, 3, 4, 5], vec![2, 6, 12]));
    });
}
