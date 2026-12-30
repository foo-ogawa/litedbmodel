//! A generated function declares the types of its arguments and of the columns it gives: another type does not compile. The
//! wrong uses are in `typed_call_wrong.rs`, which is empty without one of the cfgs that these tests compile it with.

use std::process::Command;

// @verifies FR-023-02
#[test]
fn a_call_with_another_type_does_not_compile_on_sqlite() {
    assert_refused(
        "typed_call_wrong_sqlite",
        "wrong_argument",
        "expected `i64`, found `&str`",
    );
}

// @verifies FR-023-02
#[test]
fn a_call_with_another_type_does_not_compile_on_postgres() {
    assert_refused(
        "typed_call_wrong_postgres",
        "wrong_argument",
        "expected `i64`, found `&str`",
    );
}

// @verifies FR-023-02
#[test]
fn a_call_with_another_type_does_not_compile_on_mysql() {
    assert_refused(
        "typed_call_wrong_mysql",
        "wrong_argument",
        "expected `i64`, found `&str`",
    );
}

// @verifies FR-019-01
#[test]
fn a_null_in_a_column_that_holds_none_does_not_compile_on_sqlite() {
    assert_refused(
        "typed_call_wrong_sqlite",
        "null_in_a_column",
        "expected `String`, found `Option<_>`",
    );
}

// @verifies FR-019-01
#[test]
fn a_null_in_a_column_that_holds_none_does_not_compile_on_postgres() {
    assert_refused(
        "typed_call_wrong_postgres",
        "null_in_a_column",
        "expected `String`, found `Option<_>`",
    );
}

// @verifies FR-019-01
#[test]
fn a_null_in_a_column_that_holds_none_does_not_compile_on_mysql() {
    assert_refused(
        "typed_call_wrong_mysql",
        "null_in_a_column",
        "expected `String`, found `Option<_>`",
    );
}

fn assert_refused(module: &str, wrong: &str, message: &str) {
    let out = Command::new(env!("CARGO"))
        .args([
            "rustc",
            "--test",
            "typed_call_wrong",
            "--profile",
            "test",
            "--",
            "--cfg",
            module,
            "--cfg",
            wrong,
        ])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .expect("cargo runs");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        !out.status.success() && err.contains("error[E0308]") && err.contains(message),
        "it compiled, or failed otherwise:\n{err}"
    );
}
