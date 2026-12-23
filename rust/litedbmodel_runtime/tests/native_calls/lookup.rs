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
pub struct Person {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
pub async fn findUnique(email: String) -> Result<Option<Person>, BehaviorError> {
    rt::query_opt("SELECT id, email, name FROM users WHERE email = ? LIMIT 1", &rt::READ, &["id", "email", "name"], &[&email], |row| {
        let email = row.opt_string(1, "Person", "email")?;
        let id = row.int(0, "Person", "id")?;
        let name = row.opt_string(2, "Person", "name")?;
        Ok(Person { email, id, name })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}
