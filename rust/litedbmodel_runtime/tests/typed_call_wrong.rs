//! A call of a generated function with an argument of another type, and a null in a column that holds none: `typed_call.rs`
//! asks that neither compiles, with the module of each database.
#![allow(unexpected_cfgs)]
#![cfg(any(
    typed_call_wrong_sqlite,
    typed_call_wrong_postgres,
    typed_call_wrong_mysql
))]

#[cfg_attr(typed_call_wrong_sqlite, path = "../../livedb_runner/src/gen/sqlite.rs")]
#[cfg_attr(typed_call_wrong_postgres, path = "../../livedb_runner/src/gen/postgres.rs")]
#[cfg_attr(typed_call_wrong_mysql, path = "../../livedb_runner/src/gen/mysql.rs")]
#[allow(non_camel_case_types, clippy::all)]
#[rustfmt::skip]
mod behaviors;

#[cfg(wrong_argument)]
#[test]
fn wrong() {
    let _ = behaviors::page("1", 0);
}

#[cfg(null_in_a_column)]
#[test]
fn wrong() {
    let _ = behaviors::ConfName { id: 1, name: None };
}
