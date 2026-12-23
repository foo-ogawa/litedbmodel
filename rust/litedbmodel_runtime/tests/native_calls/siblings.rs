#![allow(non_snake_case)]

use litedbmodel_runtime::rt;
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
pub struct Comment {
    pub body: Option<String>, // "body"
    pub id: i64, // "id"
    pub post_id: Option<i64>, // "post_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct Thread {
    pub author_id: Option<i64>, // "author_id"
    pub comments: Vec<Comment>, // "comments"
    pub id: i64, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct Profile {
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
    pub posts: Vec<Thread>, // "posts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct More {
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
    pub notes: Vec<Article>, // "notes"
    pub posts: Vec<Thread>, // "posts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct All {
    pub id: i64, // "id"
    pub latestNote: Option<Article>, // "latestNote"
    pub name: Option<String>, // "name"
    pub notes: Vec<Article>, // "notes"
    pub posts: Vec<Thread>, // "posts"
}

#[rustfmt::skip]
pub async fn usersWithPosts() -> Result<Vec<All>, BehaviorError> {
    let mut users = Vec::new();
    let mut users_keys = Vec::new();
    let mut users_by_key: HashMap<i64, usize> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id,name FROM users ORDER BY id", &rt::READ, &["id", "name"], &[], |row| {
        let id = row.int(0, "All", "id")?;
        let name = row.opt_string(1, "All", "name")?;
        let item = All { id, name, posts: Vec::new(), notes: Vec::new(), latestNote: None };
        let key = item.id;
        users_by_key.insert(key, users.len());
        users_keys.push(key);
        users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if users_keys.is_empty() { return Ok(users); }
    let mut posts_keys = Vec::new();
    let mut posts_by_key: HashMap<i64, (usize, usize)> = HashMap::new();
    rt::query("SELECT id,author_id,title FROM posts WHERE author_id = ANY(?::bigint[]) ORDER BY id", &rt::READ, &["id", "author_id", "title"], &[&users_keys], |row| {
        let author_id = row.opt_int(1, "Thread", "author_id")?;
        let id = row.int(0, "Thread", "id")?;
        let title = row.opt_string(2, "Thread", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some(&p0) = users_by_key.get(&k0) else { return Ok(()); };
        let item = Thread { author_id, id, title, comments: Vec::new() };
        let target = &mut users[p0].posts;
        let key = item.id;
        posts_by_key.insert(key, (p0, target.len()));
        posts_keys.push(key);
        target.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n2", "fail", e))??;
    rt::query("SELECT id,author_id,title FROM notes WHERE author_id = ANY(?::bigint[]) ORDER BY id", &rt::READ, &["id", "author_id", "title"], &[&users_keys], |row| {
        let author_id = row.opt_int(1, "Article", "author_id")?;
        let id = row.int(0, "Article", "id")?;
        let title = row.opt_string(2, "Article", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some(&p0) = users_by_key.get(&k0) else { return Ok(()); };
        let item = Article { author_id, id, title };
        let target = &mut users[p0].notes;
        target.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n3", "fail", e))??;
    rt::query("SELECT id,author_id,title FROM notes WHERE author_id = ANY(?::bigint[]) ORDER BY id DESC", &rt::READ, &["id", "author_id", "title"], &[&users_keys], |row| {
        let author_id = row.opt_int(1, "Article", "author_id")?;
        let id = row.int(0, "Article", "id")?;
        let title = row.opt_string(2, "Article", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some(&p0) = users_by_key.get(&k0) else { return Ok(()); };
        let item = Article { author_id, id, title };
        let target = &mut users[p0].latestNote;
        if target.is_some() { return Ok(()); }
        *target = Some(item);
        Ok(())
    }).await.map_err(|e| op_failed("n4", "fail", e))??;
    if !posts_keys.is_empty() {
        rt::query("SELECT id,post_id,body FROM comments WHERE post_id = ANY(?::bigint[]) ORDER BY id", &rt::READ, &["id", "post_id", "body"], &[&posts_keys], |row| {
            let body = row.opt_string(2, "Comment", "body")?;
            let id = row.int(0, "Comment", "id")?;
            let post_id = row.opt_int(1, "Comment", "post_id")?;
            let Some(k0) = post_id else { return Ok(()); };
            let Some(&(p0, p1)) = posts_by_key.get(&k0) else { return Ok(()); };
            let item = Comment { body, id, post_id };
            let target = &mut users[p0].posts[p1].comments;
            target.push(item);
            Ok(())
        }).await.map_err(|e| op_failed("n6", "fail", e))??;
    }
    Ok(users)
}
