//! How a transaction ends, on each database: the scenarios the other languages run too. A statement has finished when its call
//! returns, so no transaction ends before one of its statements, and one that comes after the end comes from another thread. Gated like the other live suites:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p livedb_runner --features livedb --test transaction_end

#![cfg(feature = "livedb")]

#[path = "own_database/mod.rs"]
mod own_database;

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    create_middleware, use_middleware, ConfigDialect, DBModel, RunInfo, SeamResult, SqlHookFn,
    SqlNext, TransactionOptions, Value,
};
use own_database::{ok, Database};

// An INSERT that was sent would be saved: no transaction is open by then.
fn a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent(kind: ConfigDialect) {
    let db = Database::open(kind, "scp_transaction_end_rust", None);
    Middleware::run(|| {
        let (end, ended) = std::sync::mpsc::channel();
        let ended = std::cell::Cell::new(Some(ended));
        let work = || {
            DBModel::execute("INSERT INTO t (v) VALUES (1)", &[])?;
            let ended = ended.take().unwrap();
            Ok(std::thread::spawn(move || {
                ended.recv().unwrap();
                DBModel::execute("INSERT INTO t (v) VALUES (2)", &[]).map(|_| ())
            }))
        };
        let late = ok(DBModel::transaction(work, TransactionOptions::default()));
        end.send(()).unwrap();
        assert!(late.join().unwrap().is_err());
    });
    assert_eq!(db.see("SELECT v FROM t"), [1]);
}

// @verifies FR-039-01, FR-039-02
#[test]
fn a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent_sqlite() {
    a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent(ConfigDialect::Sqlite);
}

// @verifies FR-039-01, FR-039-02
#[test]
fn a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent_postgres() {
    a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent(ConfigDialect::Postgres);
}

// @verifies FR-039-01, FR-039-02
#[test]
fn a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent_mysql() {
    a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent(ConfigDialect::Mysql);
}

fn a_commit_that_a_middleware_does_not_pass_on_is_no_success(kind: ConfigDialect) {
    let db = Database::open(kind, "scp_transaction_end_rust", None);
    Middleware::run(|| {
        let hook = SqlHookFn(|sql: &str, params: &[Value], next: &SqlNext| {
            if sql == "COMMIT" {
                return Ok(SeamResult::Run(RunInfo {
                    changes: 0,
                    last_insert_rowid: 0,
                }));
            }
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        let save = || DBModel::execute("INSERT INTO t (v) VALUES (1)", &[]).map(|_| ());
        let failure = DBModel::transaction(save, TransactionOptions::default()).unwrap_err();
        let said = &failure.message;
        assert!(
            said.contains("did not pass 'COMMIT' on to the database"),
            "{said}"
        );
    });
    assert!(db.see("SELECT v FROM t").is_empty());
}

// @verifies FR-039-03
#[test]
fn a_commit_that_a_middleware_does_not_pass_on_is_no_success_sqlite() {
    a_commit_that_a_middleware_does_not_pass_on_is_no_success(ConfigDialect::Sqlite);
}

// @verifies FR-039-03
#[test]
fn a_commit_that_a_middleware_does_not_pass_on_is_no_success_postgres() {
    a_commit_that_a_middleware_does_not_pass_on_is_no_success(ConfigDialect::Postgres);
}

// @verifies FR-039-03
#[test]
fn a_commit_that_a_middleware_does_not_pass_on_is_no_success_mysql() {
    a_commit_that_a_middleware_does_not_pass_on_is_no_success(ConfigDialect::Mysql);
}
