//! The types of the hand-written sides, and the nesting of children under their parents.

use std::collections::HashMap;

// @implements BENCH-2
pub struct User {
    pub id: i64,
    pub email: Option<String>,
    pub name: Option<String>,
}
// @implements BENCH-2
pub struct UserWithPosts {
    pub id: i64,
    pub email: Option<String>,
    pub name: Option<String>,
    pub posts: Vec<Post>,
}
// @implements BENCH-2
pub struct Post {
    pub id: i64,
    pub title: Option<String>,
    pub content: Option<String>,
    pub published: Option<i64>,
    pub author_id: Option<i64>,
    pub created_at: Option<String>,
    pub comments: Vec<Comment>,
}
// @implements BENCH-2
pub struct Comment {
    pub id: i64,
    pub body: Option<String>,
    pub post_id: Option<i64>,
}
// @implements BENCH-2
pub struct TenantUser {
    pub tenant_id: i64,
    pub user_id: i64,
    pub name: Option<String>,
    pub posts: Vec<TenantPost>,
}
// @implements BENCH-2
pub struct TenantPost {
    pub tenant_id: i64,
    pub post_id: i64,
    pub user_id: Option<i64>,
    pub title: Option<String>,
    pub comments: Vec<TenantComment>,
}
// @implements BENCH-2
pub struct TenantComment {
    pub tenant_id: i64,
    pub comment_id: i64,
    pub post_id: Option<i64>,
    pub body: Option<String>,
}

// @implements BENCH-2
pub fn nest(
    mut users: Vec<UserWithPosts>,
    posts: Vec<Post>,
    comments: Vec<Comment>,
) -> Vec<UserWithPosts> {
    let mut by_post: HashMap<i64, Vec<Comment>> = HashMap::with_capacity(posts.len());
    for c in comments {
        if let Some(post) = c.post_id {
            by_post.entry(post).or_default().push(c);
        }
    }
    let mut by_user: HashMap<i64, Vec<Post>> = HashMap::with_capacity(users.len());
    for mut p in posts {
        p.comments = by_post.remove(&p.id).unwrap_or_default();
        if let Some(author) = p.author_id {
            by_user.entry(author).or_default().push(p);
        }
    }
    for u in &mut users {
        u.posts = by_user.remove(&u.id).unwrap_or_default();
    }
    users
}

// @implements BENCH-2
pub fn nest_tenants(
    mut users: Vec<TenantUser>,
    posts: Vec<TenantPost>,
    comments: Vec<TenantComment>,
) -> Vec<TenantUser> {
    let mut by_post: HashMap<(i64, i64), Vec<TenantComment>> = HashMap::with_capacity(posts.len());
    for c in comments {
        if let Some(post) = c.post_id {
            by_post.entry((c.tenant_id, post)).or_default().push(c);
        }
    }
    let mut by_user: HashMap<(i64, i64), Vec<TenantPost>> = HashMap::with_capacity(users.len());
    for mut p in posts {
        p.comments = by_post
            .remove(&(p.tenant_id, p.post_id))
            .unwrap_or_default();
        if let Some(user) = p.user_id {
            by_user.entry((p.tenant_id, user)).or_default().push(p);
        }
    }
    for u in &mut users {
        u.posts = by_user
            .remove(&(u.tenant_id, u.user_id))
            .unwrap_or_default();
    }
    users
}
