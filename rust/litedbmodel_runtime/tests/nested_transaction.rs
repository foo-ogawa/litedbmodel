//! A transaction opened inside one joins it and sets no savepoint.

use litedbmodel_runtime::generated::{run_in_transaction, run_sql};
use litedbmodel_runtime::internal::{execute_sql, write_sql, WireValue};
use litedbmodel_runtime::{for_driver, with_ambient_context, BehaviorError, SqliteDriver};

// @implements TX-10-2
fn insert(id: i64) -> Result<i64, BehaviorError> {
    write_sql(
        "INSERT INTO t (id) VALUES (?)",
        vec![WireValue::Int(id)],
        "",
        "",
        0,
        0,
        None,
    )
}

// When the inner transaction fails and the outer one takes the failure and goes on, the row the inner one wrote
// before failing is committed with the outer's.
// @verifies TX-10-2
#[test]
fn a_nested_transaction_joins_the_outer_one() {
    let d =
        SqliteDriver::in_memory(&["CREATE TABLE t (id INTEGER PRIMARY KEY)".to_string()]).unwrap();
    let ctx = for_driver(&d);
    let rows = with_ambient_context(&ctx, || {
        let outer = run_in_transaction(
            || {
                insert(1)?;
                let inner = run_in_transaction(
                    || {
                        insert(2)?;
                        Err::<(), _>(BehaviorError::new("INNER", "inner"))
                    },
                    None,
                    None,
                )?;
                assert_eq!(
                    inner.unwrap_err().code,
                    "INNER",
                    "the inner transaction's own failure"
                );
                insert(3)
            },
            None,
            None,
        )?;
        outer?;
        execute_sql("SELECT id FROM t ORDER BY id", vec![], "", "", 0, 0, None)
    })
    .expect("the outer transaction commits");
    let ids: Vec<WireValue> = rows
        .into_iter()
        .map(|r| match r {
            WireValue::Row(mut r) => r.take("id").unwrap(),
            _ => panic!("row"),
        })
        .collect();
    assert_eq!(
        ids,
        [1, 2, 3].map(WireValue::Int),
        "the inner write is kept"
    );
}

// A leaf called with the ctx from before the transaction, inside the function of one, runs on the same connection: it is
// part of the transaction.
// @verifies REQ-2
#[test]
fn a_leaf_with_the_outer_ctx_is_part_of_the_transaction() {
    let d =
        SqliteDriver::in_memory(&["CREATE TABLE t (id INTEGER PRIMARY KEY)".to_string()]).unwrap();
    let ctx = for_driver(&d);
    let count = || {
        execute_sql("SELECT id FROM t", vec![], "", "", 0, 0, None)
            .unwrap()
            .len()
    };
    with_ambient_context(&ctx, || {
        let outcome = run_in_transaction(
            || {
                insert(1)?;
                with_ambient_context(&ctx, || {
                    assert_eq!(count(), 1, "it sees the row just written");
                    run_sql("INSERT INTO t (id) VALUES (2)", vec![], None)
                })?;
                Err::<(), _>(BehaviorError::new("ROLL_BACK", "roll back"))
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(outcome.unwrap_err().code, "ROLL_BACK");
        assert_eq!(count(), 0, "the ROLLBACK undoes both");
    });
}
