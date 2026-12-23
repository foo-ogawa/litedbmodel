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
pub struct Article {
    pub id: i64, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
pub async fn feed(authorId: Option<i64>, title: Option<String>) -> Result<Vec<Article>, BehaviorError> {
    let (text_n0, params_n0) = rt::dynamic_where("SELECT id, title FROM posts", &[], &[(authorId.is_none(), "author_id = ?", &[&authorId]), (title.is_none(), "title = ?", &[&title])], "WHERE", " ORDER BY id", &[]);
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query(&text_n0, &rt::READ, &["id", "title"], &params_n0, |row| {
        let id = row.int(0, "Article", "id")?;
        let title = row.opt_string(1, "Article", "title")?;
        let item = Article { id, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}
