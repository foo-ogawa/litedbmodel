#![allow(non_snake_case)]

use litedbmodel_runtime::rt;
use std::collections::hash_map::Entry;
use std::collections::HashMap;

pub use litedbmodel_runtime::BehaviorError;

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
pub struct FindAllRow {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct FilterPaginateSortRow {
    pub author_id: Option<i64>, // "author_id"
    pub content: Option<String>, // "content"
    pub created_at: Option<String>, // "created_at"
    pub id: i64, // "id"
    pub published: Option<i64>, // "published"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct FindFirstRow {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct FindUniqueRow {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindAllRowColumns {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindAllRow_posts {
    pub author_id: Option<i64>, // "author_id"
    pub id: i64, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindAllRow {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
    pub posts: Vec<NestedFindAllRow_posts>, // "posts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindFirstRowColumns {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindFirstRow_posts {
    pub author_id: Option<i64>, // "author_id"
    pub id: i64, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindFirstRow {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
    pub posts: Vec<NestedFindFirstRow_posts>, // "posts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindUniqueRowColumns {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindUniqueRow_posts {
    pub author_id: Option<i64>, // "author_id"
    pub id: i64, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedFindUniqueRow {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
    pub posts: Vec<NestedFindUniqueRow_posts>, // "posts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedRelationsRowColumns {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedRelationsRow_postsColumns {
    pub author_id: Option<i64>, // "author_id"
    pub id: i64, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedRelationsRow_posts_comments {
    pub body: Option<String>, // "body"
    pub id: i64, // "id"
    pub post_id: Option<i64>, // "post_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedRelationsRow_posts {
    pub author_id: Option<i64>, // "author_id"
    pub comments: Vec<NestedRelationsRow_posts_comments>, // "comments"
    pub id: i64, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NestedRelationsRow {
    pub email: Option<String>, // "email"
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
    pub posts: Vec<NestedRelationsRow_posts>, // "posts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CompositeRelationsRowColumns {
    pub name: Option<String>, // "name"
    pub tenant_id: Option<i64>, // "tenant_id"
    pub user_id: Option<i64>, // "user_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CompositeRelationsRow_postsColumns {
    pub post_id: Option<i64>, // "post_id"
    pub tenant_id: Option<i64>, // "tenant_id"
    pub title: Option<String>, // "title"
    pub user_id: Option<i64>, // "user_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CompositeRelationsRow_posts_comments {
    pub body: Option<String>, // "body"
    pub comment_id: Option<i64>, // "comment_id"
    pub post_id: Option<i64>, // "post_id"
    pub tenant_id: Option<i64>, // "tenant_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CompositeRelationsRow_posts {
    pub comments: Vec<CompositeRelationsRow_posts_comments>, // "comments"
    pub post_id: Option<i64>, // "post_id"
    pub tenant_id: Option<i64>, // "tenant_id"
    pub title: Option<String>, // "title"
    pub user_id: Option<i64>, // "user_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CompositeRelationsRow {
    pub name: Option<String>, // "name"
    pub posts: Vec<CompositeRelationsRow_posts>, // "posts"
    pub tenant_id: Option<i64>, // "tenant_id"
    pub user_id: Option<i64>, // "user_id"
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
pub struct CreateManyRecord {
    pub email: Option<String>, // "email"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UpsertManyRecord {
    pub email: Option<String>, // "email"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UpdateManyRecord {
    pub id: i64, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CreateUserRow {
    pub id: i64, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UpsertUserRow {
    pub id: i64, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UpdateUserRow {
    pub id: i64, // "id"
}

#[rustfmt::skip]
pub async fn findAll() -> Result<Vec<FindAllRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", &rt::READ, &["id", "email", "name"], &[], |row| {
        let email = row.opt_string(1, "FindAllRow", "email")?;
        let id = row.int(0, "FindAllRow", "id")?;
        let name = row.opt_string(2, "FindAllRow", "name")?;
        let item = FindAllRow { email, id, name };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn filterPaginateSort(published: i64) -> Result<Vec<FilterPaginateSortRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, title, content, published, author_id, created_at FROM benchmark_posts WHERE published = ? ORDER BY created_at DESC LIMIT 20 OFFSET 10", &rt::READ, &["id", "title", "content", "published", "author_id", "created_at"], &[&published], |row| {
        let author_id = row.opt_int(4, "FilterPaginateSortRow", "author_id")?;
        let content = row.opt_string(2, "FilterPaginateSortRow", "content")?;
        let created_at = row.opt_string(5, "FilterPaginateSortRow", "created_at")?;
        let id = row.int(0, "FilterPaginateSortRow", "id")?;
        let published = row.opt_int(3, "FilterPaginateSortRow", "published")?;
        let title = row.opt_string(1, "FilterPaginateSortRow", "title")?;
        let item = FilterPaginateSortRow { author_id, content, created_at, id, published, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn findFirst(name: String) -> Result<Option<FindFirstRow>, BehaviorError> {
    rt::query_opt("SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1", &rt::READ, &["id", "email", "name"], &[&name], |row| {
        let email = row.opt_string(1, "FindFirstRow", "email")?;
        let id = row.int(0, "FindFirstRow", "id")?;
        let name = row.opt_string(2, "FindFirstRow", "name")?;
        Ok(FindFirstRow { email, id, name })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn findUnique(email: String) -> Result<Option<FindUniqueRow>, BehaviorError> {
    rt::query_opt("SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1", &rt::READ, &["id", "email", "name"], &[&email], |row| {
        let email = row.opt_string(1, "FindUniqueRow", "email")?;
        let id = row.int(0, "FindUniqueRow", "id")?;
        let name = row.opt_string(2, "FindUniqueRow", "name")?;
        Ok(FindUniqueRow { email, id, name })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn nestedFindAll() -> Result<Vec<NestedFindAllRow>, BehaviorError> {
    let mut benchmark_users = Vec::new();
    let mut benchmark_users_keys = Vec::new();
    let mut benchmark_users_by_key: HashMap<i64, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", &rt::READ, &["id", "email", "name"], &[], |row| {
        let email = row.opt_string(1, "NestedFindAllRow", "email")?;
        let id = row.int(0, "NestedFindAllRow", "id")?;
        let name = row.opt_string(2, "NestedFindAllRow", "name")?;
        let item = NestedFindAllRow { email, id, name, posts: Vec::new() };
        let key = item.id;
        match benchmark_users_by_key.entry(key) {
            Entry::Vacant(slot) => {
                benchmark_users_keys.push(*slot.key());
                slot.insert((benchmark_users.len(), Vec::new()));
            }
            Entry::Occupied(mut slot) => slot.get_mut().1.push(benchmark_users.len()),
        }
        benchmark_users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if benchmark_users_keys.is_empty() { return Ok(benchmark_users); }
    rt::query("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "title", "author_id"], &[&benchmark_users_keys], |row| {
        let author_id = row.opt_int(2, "NestedFindAllRow_posts", "author_id")?;
        let id = row.int(0, "NestedFindAllRow_posts", "id")?;
        let title = row.opt_string(1, "NestedFindAllRow_posts", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = benchmark_users_by_key.get(&k0) else { return Ok(()); };
        let item = NestedFindAllRow_posts { author_id, id, title };
        let mut attach = |p0: usize, item: NestedFindAllRow_posts| {
            let target = &mut benchmark_users[p0].posts;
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
    Ok(benchmark_users)
}

#[rustfmt::skip]
pub async fn nestedFindFirst(name: String) -> Result<Option<NestedFindFirstRow>, BehaviorError> {
    let Some(mut benchmark_users) = rt::query_opt("SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1", &rt::READ, &["id", "email", "name"], &[&name], |row| {
        let email = row.opt_string(1, "NestedFindFirstRow", "email")?;
        let id = row.int(0, "NestedFindFirstRow", "id")?;
        let name = row.opt_string(2, "NestedFindFirstRow", "name")?;
        Ok(NestedFindFirstRow { email, id, name, posts: Vec::new() })
    }).await.map_err(|e| op_failed("n0", "fail", e))?? else { return Ok(None); };
    let benchmark_users_keys = vec![benchmark_users.id];
    rt::query("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "title", "author_id"], &[&benchmark_users_keys], |row| {
        let author_id = row.opt_int(2, "NestedFindFirstRow_posts", "author_id")?;
        let id = row.int(0, "NestedFindFirstRow_posts", "id")?;
        let title = row.opt_string(1, "NestedFindFirstRow_posts", "title")?;
        if author_id.as_ref() != Some(&benchmark_users_keys[0]) { return Ok(()); }
        let item = NestedFindFirstRow_posts { author_id, id, title };
        let target = &mut benchmark_users.posts;
        target.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n2", "fail", e))??;
    Ok(Some(benchmark_users))
}

#[rustfmt::skip]
pub async fn nestedFindUnique(email: String) -> Result<Option<NestedFindUniqueRow>, BehaviorError> {
    let Some(mut benchmark_users) = rt::query_opt("SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1", &rt::READ, &["id", "email", "name"], &[&email], |row| {
        let email = row.opt_string(1, "NestedFindUniqueRow", "email")?;
        let id = row.int(0, "NestedFindUniqueRow", "id")?;
        let name = row.opt_string(2, "NestedFindUniqueRow", "name")?;
        Ok(NestedFindUniqueRow { email, id, name, posts: Vec::new() })
    }).await.map_err(|e| op_failed("n0", "fail", e))?? else { return Ok(None); };
    let benchmark_users_keys = vec![benchmark_users.id];
    rt::query("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "title", "author_id"], &[&benchmark_users_keys], |row| {
        let author_id = row.opt_int(2, "NestedFindUniqueRow_posts", "author_id")?;
        let id = row.int(0, "NestedFindUniqueRow_posts", "id")?;
        let title = row.opt_string(1, "NestedFindUniqueRow_posts", "title")?;
        if author_id.as_ref() != Some(&benchmark_users_keys[0]) { return Ok(()); }
        let item = NestedFindUniqueRow_posts { author_id, id, title };
        let target = &mut benchmark_users.posts;
        target.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n2", "fail", e))??;
    Ok(Some(benchmark_users))
}

#[rustfmt::skip]
pub async fn nestedRelations() -> Result<Vec<NestedRelationsRow>, BehaviorError> {
    let mut benchmark_users = Vec::new();
    let mut benchmark_users_keys = Vec::new();
    let mut benchmark_users_by_key: HashMap<i64, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", &rt::READ, &["id", "email", "name"], &[], |row| {
        let email = row.opt_string(1, "NestedRelationsRow", "email")?;
        let id = row.int(0, "NestedRelationsRow", "id")?;
        let name = row.opt_string(2, "NestedRelationsRow", "name")?;
        let item = NestedRelationsRow { email, id, name, posts: Vec::new() };
        let key = item.id;
        match benchmark_users_by_key.entry(key) {
            Entry::Vacant(slot) => {
                benchmark_users_keys.push(*slot.key());
                slot.insert((benchmark_users.len(), Vec::new()));
            }
            Entry::Occupied(mut slot) => slot.get_mut().1.push(benchmark_users.len()),
        }
        benchmark_users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if benchmark_users_keys.is_empty() { return Ok(benchmark_users); }
    let mut posts_keys = Vec::new();
    let mut posts_by_key: HashMap<i64, ((usize, usize), Vec<(usize, usize)>)> = HashMap::new();
    rt::query("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "title", "author_id"], &[&benchmark_users_keys], |row| {
        let author_id = row.opt_int(2, "NestedRelationsRow_posts", "author_id")?;
        let id = row.int(0, "NestedRelationsRow_posts", "id")?;
        let title = row.opt_string(1, "NestedRelationsRow_posts", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = benchmark_users_by_key.get(&k0) else { return Ok(()); };
        let item = NestedRelationsRow_posts { author_id, id, title, comments: Vec::new() };
        let mut attach = |p0: usize, item: NestedRelationsRow_posts| {
            let target = &mut benchmark_users[p0].posts;
            let key = item.id;
            match posts_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    posts_keys.push(*slot.key());
                    slot.insert(((p0, target.len()), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push((p0, target.len())),
            }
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
    if posts_keys.is_empty() { return Ok(benchmark_users); }
    rt::query("SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "body", "post_id"], &[&posts_keys], |row| {
        let body = row.opt_string(1, "NestedRelationsRow_posts_comments", "body")?;
        let id = row.int(0, "NestedRelationsRow_posts_comments", "id")?;
        let post_id = row.opt_int(2, "NestedRelationsRow_posts_comments", "post_id")?;
        let Some(k0) = post_id else { return Ok(()); };
        let Some((first, rest)) = posts_by_key.get(&k0) else { return Ok(()); };
        let item = NestedRelationsRow_posts_comments { body, id, post_id };
        let mut attach = |(p0, p1): (usize, usize), item: NestedRelationsRow_posts_comments| {
            let target = &mut benchmark_users[p0].posts[p1].comments;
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
    }).await.map_err(|e| op_failed("n4", "fail", e))??;
    Ok(benchmark_users)
}

#[rustfmt::skip]
pub async fn compositeRelations() -> Result<Vec<CompositeRelationsRow>, BehaviorError> {
    let mut benchmark_tenant_users = Vec::new();
    let mut benchmark_tenant_users_keys = Vec::new();
    let mut benchmark_tenant_users_by_key: HashMap<(i64, i64), (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100", &rt::READ, &["tenant_id", "user_id", "name"], &[], |row| {
        let name = row.opt_string(2, "CompositeRelationsRow", "name")?;
        let tenant_id = row.opt_int(0, "CompositeRelationsRow", "tenant_id")?;
        let user_id = row.opt_int(1, "CompositeRelationsRow", "user_id")?;
        let item = CompositeRelationsRow { name, tenant_id, user_id, posts: Vec::new() };
        if let (Some(v0), Some(v1)) = (item.tenant_id, item.user_id) {
            let key = (v0, v1);
            match benchmark_tenant_users_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    benchmark_tenant_users_keys.push(*slot.key());
                    slot.insert((benchmark_tenant_users.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(benchmark_tenant_users.len()),
            }
        }
        benchmark_tenant_users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if benchmark_tenant_users_keys.is_empty() { return Ok(benchmark_tenant_users); }
    let mut posts_keys = Vec::new();
    let mut posts_by_key: HashMap<(i64, i64), ((usize, usize), Vec<(usize, usize)>)> = HashMap::new();
    rt::query("SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, benchmark_tenant_posts.user_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY post_id ASC", &rt::READ, &["tenant_id", "post_id", "user_id", "title"], &[&benchmark_tenant_users_keys], |row| {
        let post_id = row.opt_int(1, "CompositeRelationsRow_posts", "post_id")?;
        let tenant_id = row.opt_int(0, "CompositeRelationsRow_posts", "tenant_id")?;
        let title = row.opt_string(3, "CompositeRelationsRow_posts", "title")?;
        let user_id = row.opt_int(2, "CompositeRelationsRow_posts", "user_id")?;
        let (Some(k0), Some(k1)) = (tenant_id, user_id) else { return Ok(()); };
        let Some((first, rest)) = benchmark_tenant_users_by_key.get(&(k0, k1)) else { return Ok(()); };
        let item = CompositeRelationsRow_posts { post_id, tenant_id, title, user_id, comments: Vec::new() };
        let mut attach = |p0: usize, item: CompositeRelationsRow_posts| {
            let target = &mut benchmark_tenant_users[p0].posts;
            if let (Some(v0), Some(v1)) = (item.tenant_id, item.post_id) {
                let key = (v0, v1);
                match posts_by_key.entry(key) {
                    Entry::Vacant(slot) => {
                        posts_keys.push(*slot.key());
                        slot.insert(((p0, target.len()), Vec::new()));
                    }
                    Entry::Occupied(mut slot) => slot.get_mut().1.push((p0, target.len())),
                }
            }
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
    if posts_keys.is_empty() { return Ok(benchmark_tenant_users); }
    rt::query("SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, benchmark_tenant_comments.post_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY comment_id ASC", &rt::READ, &["tenant_id", "comment_id", "post_id", "body"], &[&posts_keys], |row| {
        let body = row.opt_string(3, "CompositeRelationsRow_posts_comments", "body")?;
        let comment_id = row.opt_int(1, "CompositeRelationsRow_posts_comments", "comment_id")?;
        let post_id = row.opt_int(2, "CompositeRelationsRow_posts_comments", "post_id")?;
        let tenant_id = row.opt_int(0, "CompositeRelationsRow_posts_comments", "tenant_id")?;
        let (Some(k0), Some(k1)) = (tenant_id, post_id) else { return Ok(()); };
        let Some((first, rest)) = posts_by_key.get(&(k0, k1)) else { return Ok(()); };
        let item = CompositeRelationsRow_posts_comments { body, comment_id, post_id, tenant_id };
        let mut attach = |(p0, p1): (usize, usize), item: CompositeRelationsRow_posts_comments| {
            let target = &mut benchmark_tenant_users[p0].posts[p1].comments;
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
    }).await.map_err(|e| op_failed("n4", "fail", e))??;
    Ok(benchmark_tenant_users)
}

#[rustfmt::skip]
pub async fn create(email: Option<String>, name: Option<String>) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("INSERT INTO benchmark_users (email, name) VALUES (?, ?)", &rt::WRITE, &[&email, &name]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn update(name: Option<String>, id: i64) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("UPDATE benchmark_users SET name = ? WHERE id = ?", &rt::WRITE, &[&name, &id]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn upsert(email: Option<String>, name: Option<String>) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", &rt::WRITE, &[&email, &name]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn createMany(rows: Vec<CreateManyRecord>) -> Result<WriteSummary, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.opt_text("email", r.email.as_deref()); w.opt_text("name", r.name.as_deref()); });
    let written = rt::run("INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt", &rt::WRITE, &[&encoded_n0_value0]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn upsertMany(rows: Vec<UpsertManyRecord>) -> Result<WriteSummary, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.opt_text("email", r.email.as_deref()); w.opt_text("name", r.name.as_deref()); });
    let written = rt::run("INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", &rt::WRITE, &[&encoded_n0_value0]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn updateMany(rows: Vec<UpdateManyRecord>) -> Result<WriteSummary, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.int("id", r.id); w.opt_text("name", r.name.as_deref()); });
    let written = rt::run("UPDATE benchmark_users AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', name JSON PATH '$.name')) AS v ON u.id = v.id SET u.name = JSON_UNQUOTE(v.name)", &rt::WRITE, &[&encoded_n0_value0]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn createUser(email: Option<String>, name: Option<String>) -> Result<CreateUserRow, BehaviorError> {
    rt::query_one("INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id /*scp:pk=id;ai=id*/", &rt::Options { write: true, ..rt::WRITE }, &["id"], &[&email, &name], |row| {
        let id = row.int(0, "CreateUserRow", "id")?;
        Ok(CreateUserRow { id })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn upsertUser(email: Option<String>, name: Option<String>) -> Result<UpsertUserRow, BehaviorError> {
    rt::query_one("INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name) RETURNING id /*scp:pk=id;ai=id;conflict=email*/", &rt::Options { write: true, ..rt::WRITE }, &["id"], &[&email, &name], |row| {
        let id = row.int(0, "UpsertUserRow", "id")?;
        Ok(UpsertUserRow { id })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn createPost(authorId: Option<i64>, title: Option<String>) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)", &rt::WRITE, &[&authorId, &title]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn updateUser(name: Option<String>, id: i64) -> Result<Option<UpdateUserRow>, BehaviorError> {
    rt::query_opt("UPDATE benchmark_users SET name = ? WHERE id = ? RETURNING id /*scp:pk=id;ai=id*/", &rt::Options { write: true, ..rt::WRITE }, &["id"], &[&name, &id], |row| {
        let id = row.int(0, "UpdateUserRow", "id")?;
        Ok(UpdateUserRow { id })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn retitlePosts(title: Option<String>, authorId: i64) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("UPDATE benchmark_posts SET title = ? WHERE author_id = ?", &rt::WRITE, &[&title, &authorId]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn removeUser(id: i64) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("DELETE FROM benchmark_users WHERE id = ?", &rt::WRITE, &[&id]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}
