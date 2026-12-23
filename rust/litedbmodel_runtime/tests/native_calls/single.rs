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
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct Article {
    pub author_id: Option<i64>, // "author_id"
    pub id: i64, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct Profile {
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
    pub posts: Vec<Article>, // "posts"
}

#[rustfmt::skip]
pub async fn userWithPosts(id: i64) -> Result<Option<Profile>, BehaviorError> {
    let Some(mut user) = rt::query_opt("SELECT id,name FROM users WHERE id = ?", &rt::READ, &["id", "name"], &[&id], |row| {
        let id = row.int(0, "Profile", "id")?;
        let name = row.opt_string(1, "Profile", "name")?;
        Ok(Profile { id, name, posts: Vec::new() })
    }).await.map_err(|e| op_failed("n0", "fail", e))?? else { return Ok(None); };
    let user_keys = vec![user.id];
    rt::query("SELECT id,author_id,title FROM posts WHERE author_id = ANY(?::bigint[]) ORDER BY id", &rt::READ, &["id", "author_id", "title"], &[&user_keys], |row| {
        let author_id = row.opt_int(1, "Article", "author_id")?;
        let id = row.int(0, "Article", "id")?;
        let title = row.opt_string(2, "Article", "title")?;
        if author_id.as_ref() != Some(&user_keys[0]) { return Ok(()); }
        let item = Article { author_id, id, title };
        let target = &mut user.posts;
        target.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n2", "fail", e))??;
    Ok(Some(user))
}
