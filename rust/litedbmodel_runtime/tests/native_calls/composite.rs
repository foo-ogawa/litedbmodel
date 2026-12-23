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
pub struct Article {
    pub author_id: Option<i64>, // "author_id"
    pub id: i64, // "id"
    pub tenant_id: i64, // "tenant_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct Person {
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
    pub tenant_id: i64, // "tenant_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct Result {
    pub author: Option<Person>, // "author"
    pub author_id: Option<i64>, // "author_id"
    pub id: i64, // "id"
    pub tenant_id: i64, // "tenant_id"
}

#[rustfmt::skip]
pub async fn withAuthors() -> std::result::Result<Vec<Result>, BehaviorError> {
    let mut articles = Vec::new();
    let mut articles_keys = Vec::new();
    let mut articles_by_key: HashMap<(i64, i64), (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id,tenant_id,author_id FROM posts ORDER BY id", &rt::READ, &["id", "tenant_id", "author_id"], &[], |row| {
        let author_id = row.opt_int(2, "Result", "author_id")?;
        let id = row.int(0, "Result", "id")?;
        let tenant_id = row.int(1, "Result", "tenant_id")?;
        let item = Result { author_id, id, tenant_id, author: None };
        if let Some(v0) = item.author_id {
            let key = (item.tenant_id, v0);
            match articles_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    articles_keys.push(*slot.key());
                    slot.insert((articles.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(articles.len()),
            }
        }
        articles.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if articles_keys.is_empty() { return Ok(articles); }
    rt::query("SELECT id,tenant_id,name FROM users WHERE (tenant_id,id) IN (SELECT value->>0,value->>1 FROM json_each(?))", &rt::READ, &["id", "tenant_id", "name"], &[&articles_keys], |row| {
        let id = row.int(0, "Person", "id")?;
        let name = row.opt_string(2, "Person", "name")?;
        let tenant_id = row.int(1, "Person", "tenant_id")?;
        let Some((first, rest)) = articles_by_key.get(&(tenant_id, id)) else { return Ok(()); };
        let item = Person { id, name, tenant_id };
        let mut attach = |p0: usize, item: Person| {
            let target = &mut articles[p0].author;
            if target.is_some() { return; }
            *target = Some(item);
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
    Ok(articles)
}
