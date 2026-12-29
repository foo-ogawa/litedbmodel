//! What a middleware does with a statement of a transaction (`common/tx_control.rs`), on SQLite.
#![cfg(feature = "livedb")]

mod common;

use common::tx_control::{Databases, TBL};
use litedbmodel_runtime::internal::TxDialect;
use litedbmodel_runtime::SqliteDriver;

// @verifies MW-1-1, MW-1-01, TX-4, TX-10
#[test]
fn what_a_middleware_does_with_a_statement_of_the_transaction_sqlite() {
    let file = std::env::temp_dir().join(format!("tx-control-{}.sqlite", std::process::id()));
    let path = file.to_str().expect("path");
    let _ = std::fs::remove_file(&file);
    common::scoped(|| {
        let [own, outside] = [(); 2].map(|()| SqliteDriver::open(path).expect("sqlite"));
        let db = Databases {
            dialect: TxDialect::Sqlite,
            own: &own,
            outside: &outside,
        };
        db.run(&format!("CREATE TABLE {TBL} (v INTEGER)"));
        db.every_act_on_every_statement();
    });
    std::fs::remove_file(&file).expect("remove");
}
