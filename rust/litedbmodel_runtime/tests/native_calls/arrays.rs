#![allow(non_snake_case)]

use litedbmodel_runtime::rt;
use std::collections::hash_map::Entry;
use std::collections::HashMap;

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
    pub id: String, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct Article {
    pub author_id: Option<String>, // "author_id"
    pub id: i64, // "id"
    pub meta: String, // "meta"
    pub tags: Vec<String>, // "tags"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct Profile {
    pub id: String, // "id"
    pub name: Option<String>, // "name"
    pub posts: Vec<Article>, // "posts"
}

#[rustfmt::skip]
pub async fn usersWithPosts() -> Result<Vec<Profile>, BehaviorError> {
    let mut users = Vec::new();
    let mut users_keys = Vec::new();
    let mut users_by_key: HashMap<String, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id,name FROM users ORDER BY name", &rt::READ, &["id", "name"], &[], |row| {
        let id = row.string(0, "Profile", "id")?;
        let name = row.opt_string(1, "Profile", "name")?;
        let item = Profile { id, name, posts: Vec::new() };
        let key = item.id.clone();
        match users_by_key.entry(key) {
            Entry::Vacant(slot) => {
                users_keys.push(slot.key().clone());
                slot.insert((users.len(), Vec::new()));
            }
            Entry::Occupied(mut slot) => slot.get_mut().1.push(users.len()),
        }
        users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if users_keys.is_empty() { return Ok(users); }
    rt::query("SELECT id,author_id,tags,meta FROM posts WHERE author_id = ANY(?::text[]) ORDER BY id", &rt::READ, &["id", "author_id", "tags", "meta"], &[&users_keys], |row| {
        let author_id = row.opt_string(1, "Article", "author_id")?;
        let id = row.int(0, "Article", "id")?;
        let meta = row.string(3, "Article", "meta")?;
        let tags = row.string_list(2, "Article", "tags")?;
        let Some(k0) = author_id.as_ref() else { return Ok(()); };
        let Some((first, rest)) = users_by_key.get(k0) else { return Ok(()); };
        let item = Article { author_id, id, meta, tags };
        let mut attach = |p0: usize, item: Article| {
            let target = &mut users[p0].posts;
            target.push(item);
        };
        if let Some((last, others)) = rest.split_last() {
            attach(*first, item.clone());
            for &pos in others { attach(pos, item.clone()); }
            attach(*last, item);
        } else {
            attach(*first, item);
        }
        Ok(())
    }).await.map_err(|e| op_failed("n2", "fail", e))??;
    Ok(users)
}
