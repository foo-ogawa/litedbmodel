//! What a middleware does with a statement of a transaction (`common/tx_control.rs`), on the live PG (:5433) and MySQL
//! (:3307).
#![cfg(feature = "livedb")]

mod common;

use common::tx_control::{Act, Databases, TBL};
use litedbmodel_runtime::internal::TxDialect;
use litedbmodel_runtime::{Driver, MysqlDriver, PostgresDriver};

/// The gate this suite runs behind (declared in `livedb-gates.env`).
// @implements TX-13
const GATE: &str = "LITEDBMODEL_TX_BOUNDARY";

fn with_table(
    dialect: TxDialect,
    own: &dyn Driver,
    outside: &dyn Driver,
    test: impl Fn(&Databases),
) {
    let db = Databases {
        dialect,
        own,
        outside,
    };
    common::scoped(|| {
        db.run(&format!("DROP TABLE IF EXISTS {TBL}"));
        db.run(&format!("CREATE TABLE {TBL} (v INT)"));
        test(&db);
        db.run(&format!("DROP TABLE {TBL}"));
    });
}

// @verifies MW-1-1, MW-1-01, TX-4, TX-10
#[test]
fn what_a_middleware_does_with_a_statement_of_the_transaction_postgres() {
    common::require_live_db(GATE);
    let [own, outside] =
        [(); 2].map(|()| PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect"));
    with_table(TxDialect::Postgres, &own, &outside, |db| {
        db.every_act_on_every_statement();
        // The failure of the COMMIT is given, when the middleware hides it: this constraint is checked by the COMMIT
        db.run(&format!(
            "ALTER TABLE {TBL} ADD CONSTRAINT {TBL}_once UNIQUE (v) DEFERRABLE INITIALLY DEFERRED"
        ));
        let given = db.attempt("COMMIT", Act::HidesFailure, false, false, 2);
        assert!(given.gives.contains("23505"), "{}", given.gives);
        assert!(given.saved.is_empty());
    });
}

// @verifies MW-1-1, MW-1-01, TX-4, TX-10
#[test]
fn what_a_middleware_does_with_a_statement_of_the_transaction_mysql() {
    common::require_live_db(GATE);
    let [own, outside] =
        [(); 2].map(|()| MysqlDriver::connect(&common::mysql_url()).expect("mysql connect"));
    with_table(TxDialect::Mysql, &own, &outside, |db| {
        db.every_act_on_every_statement()
    });
}
