#![allow(non_snake_case)]

use litedbmodel_runtime::rt;

pub use litedbmodel_runtime::wire::BehaviorError;

fn op_failed(node: &str, policy: &str, e: rt::Failure) -> BehaviorError {
    let mut error = BehaviorError::new(
        "OP_FAILED",
        format!("operation '{node}' failed under '{policy}' policy: {e}"),
    );
    error.cause = Some(std::sync::Arc::new(e));
    error
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct WriteSummary {
    pub changes: i64, // "changes"
    pub lastInsertRowid: i64, // "lastInsertRowid"
}

#[rustfmt::skip]
pub async fn create(email: String, name: Option<String>) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("INSERT INTO users (email, name) VALUES (?, ?)", &rt::Options { write: true, ..rt::WRITE }, &[&email, &name]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}
