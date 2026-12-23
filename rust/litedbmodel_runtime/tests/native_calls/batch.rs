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
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NewUser {
    pub active: Option<bool>, // "active"
    pub email: String, // "email"
    pub name: Option<String>, // "name"
    pub user_id: i64, // "user_id"
}

#[rustfmt::skip]
pub async fn create(rows: Vec<NewUser>) -> Result<WriteSummary, BehaviorError> {
    let encoded_n0_rows = rt::json_rows(&rows, |w, r| { w.int("user_id", r.user_id); w.text("email", &r.email); w.opt_text("name", r.name.as_deref()); w.opt_bool("active", r.active); });
    let written = rt::run("INSERT INTO users SELECT * FROM batch(?)", &rt::WRITE, &[&encoded_n0_rows]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}
