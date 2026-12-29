//! A transaction whose BEGIN, COMMIT or ROLLBACK a middleware does not simply pass on: what `transaction` gives, what is
//! saved, and whether the connection it leaves is outside the transaction. SQLite runs it in `tx_control_middleware_sqlite.rs`,
//! the database servers in `tx_control_middleware.rs`.

use std::cell::Cell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use litedbmodel_runtime::internal::{seam_run, transaction, StatementIntent, TxDialect, WireValue};
use litedbmodel_runtime::{
    create_middleware, for_driver, use_middleware, Driver, ExecutionContext, RunInfo, SeamResult,
    SqlFailure, SqlHookFn, SqlNext, TransactionOptions, Value,
};

pub const TBL: &str = "tx_control_middleware_rust";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Act {
    NotPassed,
    FailsBefore,
    FailsAfter,
    RunsTwice,
    ChangesAnswer,
    HidesFailure,
}
use Act::*;

const HOOK: &str = "the middleware";
const BODY: &str = "the function";
const VALUE: &str = "value";

/// What `transaction` gives (its value, or what its failure says) and the rows that are saved, act by act.
type Outcome = (&'static str, &'static [i64]);
const EXPECTED: [(&str, [Outcome; 5]); 5] = [
    (
        "BEGIN",
        [
            ("did not pass 'BEGIN' on to the database", &[]),
            (HOOK, &[]),
            (HOOK, &[]),
            (VALUE, &[1]),
            (VALUE, &[1]),
        ],
    ),
    (
        "INSERT",
        [
            (VALUE, &[]),
            (HOOK, &[]),
            (HOOK, &[]),
            (VALUE, &[1, 1]),
            (VALUE, &[1]),
        ],
    ),
    (
        "COMMIT",
        [
            ("did not pass 'COMMIT' on to the database", &[]),
            (HOOK, &[]),
            (HOOK, &[1]),
            (VALUE, &[1]),
            (VALUE, &[1]),
        ],
    ),
    ("ROLLBACK", [(BODY, &[]); 5]),
    (
        "ROLLBACK (rollback_only)",
        [
            (VALUE, &[]),
            (HOOK, &[]),
            (HOOK, &[]),
            (VALUE, &[]),
            (VALUE, &[]),
        ],
    ),
];

/// SQLite refuses the second one of a BEGIN, a COMMIT or a ROLLBACK, and the middleware lets that failure through.
fn sqlite_twice(statement: &str) -> Option<Outcome> {
    match statement {
        "BEGIN" => Some(("within a transaction", &[])),
        "COMMIT" => Some(("no transaction is active", &[1])),
        "ROLLBACK (rollback_only)" => Some(("no transaction is active", &[])),
        _ => None,
    }
}

fn failure(message: &str) -> SqlFailure {
    SqlFailure {
        wrapped: None,
        kind: "retryable".into(),
        policy: "retry".into(),
        sqlite_code: None,
        message: format!("{message}: Deadlock found"),
    }
}

/// `own` runs the transactions, and `outside` looks at the database.
pub struct Databases<'d> {
    pub dialect: TxDialect,
    pub own: &'d dyn Driver,
    pub outside: &'d dyn Driver,
}

/// What one transaction gave, what it saved, and how often its body ran.
pub struct Given {
    pub gives: String,
    pub saved: Vec<i64>,
    pub runs: u32,
}

impl Databases<'_> {
    pub fn run(&self, sql: &str) {
        self.outside.prepare(sql).run(&[]).expect(sql);
    }

    fn saved(&self) -> Vec<i64> {
        let rows = self
            .outside
            .prepare(&format!("SELECT v FROM {TBL} ORDER BY v"))
            .all(&[])
            .expect("saved");
        rows.iter()
            .map(|row| super::first_i64(std::slice::from_ref::<WireValue>(row)))
            .collect()
    }

    /// A transaction with the middleware on the statement that starts with `at`, then one of its own on the same connection.
    pub fn attempt(
        &self,
        at: &'static str,
        act: Act,
        rollback_only: bool,
        fails: bool,
        writes: u32,
    ) -> Given {
        let armed = Arc::new(AtomicBool::new(true));
        let on = armed.clone();
        let hook =
            move |sql: &str, params: &[Value], next: &SqlNext| -> Result<SeamResult, SqlFailure> {
                if !on.load(Ordering::SeqCst) || !sql.starts_with(at) {
                    return next(sql, params);
                }
                let answer = || {
                    Ok(SeamResult::Run(RunInfo {
                        changes: 9,
                        last_insert_rowid: 0,
                    }))
                };
                match act {
                    NotPassed => return answer(),
                    FailsBefore => return Err(failure(HOOK)),
                    HidesFailure => {
                        let _ = next(sql, params);
                        return answer();
                    }
                    _ => next(sql, params)?,
                };
                match act {
                    FailsAfter => Err(failure(HOOK)),
                    RunsTwice => next(sql, params),
                    _ => answer(),
                }
            };
        let write = |tx: &ExecutionContext, v: i64| {
            seam_run(
                tx,
                &format!("INSERT INTO {TBL} (v) VALUES ({v})"),
                &[],
                &StatementIntent::write(),
            )
        };
        super::scoped(|| {
            use_middleware(&create_middleware(Some(SqlHookFn(hook)), Some(|| ())));
            let ctx = for_driver(self.own);
            let options = TransactionOptions {
                retry_duration_ms: 1,
                rollback_only,
                ..TransactionOptions::default()
            };
            let runs = Cell::new(0);
            let result = transaction(&ctx, self.dialect, &options, |tx| {
                for _ in 0..writes {
                    write(tx, 1)?;
                }
                runs.set(runs.get() + 1);
                if fails {
                    return Err(SqlFailure {
                        kind: "driver_error".into(),
                        policy: "fail".into(),
                        ..failure(BODY)
                    });
                }
                Ok(VALUE)
            });
            let gives = result.map_or_else(|e| e.message, String::from);
            let saved = self.saved();
            armed.store(false, Ordering::SeqCst);
            transaction(&ctx, self.dialect, &TransactionOptions::default(), |tx| {
                write(tx, 5)
            })
            .expect("the next transaction");
            assert_eq!(
                self.saved(),
                [saved.clone(), vec![5]].concat(),
                "{gives}: the next transaction"
            );
            self.run(&format!("DELETE FROM {TBL}"));
            Given {
                gives,
                saved,
                runs: runs.get(),
            }
        })
    }

    pub fn every_act_on_every_statement(&self) {
        for (statement, outcomes) in EXPECTED {
            for (act, outcome) in [NotPassed, FailsBefore, FailsAfter, RunsTwice, ChangesAnswer]
                .into_iter()
                .zip(outcomes)
            {
                let twice = act == RunsTwice && self.dialect == TxDialect::Sqlite;
                let (gives, saved) = twice
                    .then(|| sqlite_twice(statement))
                    .flatten()
                    .unwrap_or(outcome);
                let at = statement.split(' ').next().unwrap();
                let given = self.attempt(
                    at,
                    act,
                    statement.contains("rollback_only"),
                    statement == "ROLLBACK",
                    1,
                );
                assert!(
                    given.gives.contains(gives),
                    "{statement}, {act:?}: {}",
                    given.gives
                );
                assert_eq!(given.saved, saved, "{statement}, {act:?}");
                // The failure of the middleware is one a transaction is run again for, but not when it is saved
                assert!(
                    saved.is_empty() || given.runs == 1,
                    "{statement}, {act:?}: the body ran {} times",
                    given.runs
                );
            }
        }
    }
}
