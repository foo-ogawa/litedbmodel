//! `in_transaction`: whether this code is in a transaction of the database, whatever is open on another.

#![cfg(feature = "livedb")]

use std::cell::RefCell;

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    BehaviorError, ConfigDialect, DBConfig, DBConfigOptions, DBModel, TransactionOptions,
};

fn sqlite() -> DBConfig {
    DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: ":memory:".into(),
        ..DBConfig::default()
    }
}

// @verifies TX-10, TX-10-02, MDB-1-01
#[test]
fn in_transaction_is_of_the_database_asked() {
    assert!(!DBModel::in_transaction(), "nothing is configured");
    DBModel::set_config(sqlite(), DBConfigOptions::default()).unwrap();
    let named = DBConfigOptions {
        connection: Some("a".into()),
        ..DBConfigOptions::default()
    };
    let a = DBModel::create_db_base(sqlite(), named).unwrap();
    let seen = RefCell::new(Vec::new());
    let now = || {
        let both = (DBModel::in_transaction(), a.in_transaction());
        seen.borrow_mut().push(both);
        Ok(())
    };
    now().unwrap(); // outside a request
    Middleware::run(|| {
        now()?;
        DBModel::with_writer(now)??;
        a.transaction(
            || {
                now()?;
                DBModel::transaction(now, TransactionOptions::default())?;
                now()
            },
            TransactionOptions::default(),
        )?;
        let undone = DBModel::transaction(
            || {
                now()?;
                Err::<(), _>(BehaviorError::new("TEST", "undo"))
            },
            TransactionOptions::default(),
        );
        assert_eq!(undone.unwrap_err().message, "undo");
        now()
    })
    .unwrap();
    let (no, both) = ((false, false), (true, true));
    let want = [
        no,
        no,
        no,
        (false, true),
        both,
        (false, true),
        (true, false),
        no,
    ];
    assert_eq!(*seen.borrow(), want);
}
