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
pub struct PostsRow {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct PostsTopRow {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct PageRow {
    pub id: Option<i64>, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct PostsByIdsRow {
    pub id: Option<i64>, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct FeedRow {
    pub author_id: Option<i64>, // "author_id"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct PagedFeedRow {
    pub author_id: Option<i64>, // "author_id"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct OptionalOnlyFeedRow {
    pub author_id: Option<i64>, // "author_id"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct QuotedOrderFeedRow {
    pub author_id: Option<i64>, // "author_id"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct QuotedWhereOrderFeedRow {
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct ViewFeedRow {
    pub author_id: Option<i64>, // "author_id"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithPostsRowColumns {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithPostsRow_postsColumns {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithPostsRow_posts_tags {
    pub id: Option<i64>, // "id"
    pub label: Option<String>, // "label"
    pub post_id: Option<i64>, // "post_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithPostsRow_posts {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub tags: Vec<UsersWithPostsRow_posts_tags>, // "tags"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithPostsRow {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
    pub posts: Vec<UsersWithPostsRow_posts>, // "posts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RacksWithBinsRowColumns {
    pub rack_no: Option<i64>, // "rack_no"
    pub site_id: Option<i64>, // "site_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RacksWithBinsRow_binsColumns {
    pub bin_no: Option<i64>, // "bin_no"
    pub rack_no: Option<i64>, // "rack_no"
    pub site_id: Option<i64>, // "site_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RacksWithBinsRow_bins_items {
    pub bin_no: Option<i64>, // "bin_no"
    pub item_no: Option<i64>, // "item_no"
    pub site_id: Option<i64>, // "site_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RacksWithBinsRow_bins {
    pub bin_no: Option<i64>, // "bin_no"
    pub items: Vec<RacksWithBinsRow_bins_items>, // "items"
    pub rack_no: Option<i64>, // "rack_no"
    pub site_id: Option<i64>, // "site_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RacksWithBinsRow {
    pub bins: Vec<RacksWithBinsRow_bins>, // "bins"
    pub rack_no: Option<i64>, // "rack_no"
    pub site_id: Option<i64>, // "site_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct PostsWithAuthorRowColumns {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct PostsWithAuthorRow_author {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
    pub post_count: Option<i64>, // "post_count"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct PostsWithAuthorRow {
    pub author: Option<PostsWithAuthorRow_author>, // "author"
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NotesRow {
    pub archived: Option<i64>, // "archived"
    pub author_id: Option<i64>, // "author_id"
    pub body: Option<String>, // "body"
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct NotesByAuthorRow {
    pub archived: Option<i64>, // "archived"
    pub author_id: Option<i64>, // "author_id"
    pub body: Option<String>, // "body"
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRowColumns {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRow_livePosts {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRowWith1 {
    pub id: Option<i64>, // "id"
    pub livePosts: Vec<UsersWithFilteredRelationsRowWith1_livePosts>, // "livePosts"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRowWith1_livePosts {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRow_notes {
    pub archived: Option<i64>, // "archived"
    pub author_id: Option<i64>, // "author_id"
    pub body: Option<String>, // "body"
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRowWith2 {
    pub id: Option<i64>, // "id"
    pub livePosts: Vec<UsersWithFilteredRelationsRowWith2_livePosts>, // "livePosts"
    pub name: Option<String>, // "name"
    pub notes: Vec<UsersWithFilteredRelationsRowWith2_notes>, // "notes"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRowWith2_livePosts {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRowWith2_notes {
    pub archived: Option<i64>, // "archived"
    pub author_id: Option<i64>, // "author_id"
    pub body: Option<String>, // "body"
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRow_latestNote {
    pub archived: Option<i64>, // "archived"
    pub author_id: Option<i64>, // "author_id"
    pub body: Option<String>, // "body"
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithFilteredRelationsRow {
    pub id: Option<i64>, // "id"
    pub latestNote: Vec<UsersWithFilteredRelationsRow_latestNote>, // "latestNote"
    pub livePosts: Vec<UsersWithFilteredRelationsRow_livePosts>, // "livePosts"
    pub name: Option<String>, // "name"
    pub notes: Vec<UsersWithFilteredRelationsRow_notes>, // "notes"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithCappedPostsRowColumns {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithCappedPostsRow_cappedPosts {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithCappedPostsRow {
    pub cappedPosts: Vec<UsersWithCappedPostsRow_cappedPosts>, // "cappedPosts"
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithUncappedPostsRowColumns {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithUncappedPostsRow_uncappedPosts {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithUncappedPostsRow {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
    pub uncappedPosts: Vec<UsersWithUncappedPostsRow_uncappedPosts>, // "uncappedPosts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithTopPostsRowColumns {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithTopPostsRow_topPosts {
    pub author_id: Option<i64>, // "author_id"
    pub created_at: Option<String>, // "created_at"
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct UsersWithTopPostsRow {
    pub id: Option<i64>, // "id"
    pub name: Option<String>, // "name"
    pub topPosts: Vec<UsersWithTopPostsRow_topPosts>, // "topPosts"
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
pub struct CreatePostReturningRow {
    pub id: Option<i64>, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RenamePostReturningRow {
    pub id: Option<i64>, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RemovePostReturningRow {
    pub id: Option<i64>, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RestatusPostsReturningRow {
    pub id: Option<i64>, // "id"
    pub status: Option<String>, // "status"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RemovePostsByAuthorReturningRow {
    pub id: Option<i64>, // "id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct TypedRowsRow {
    pub flag: Option<i64>, // "flag"
    pub id: Option<i64>, // "id"
    pub label: Option<String>, // "label"
    pub ts: Option<String>, // "ts"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CreateTagsRecord {
    pub id: Option<i64>, // "id"
    pub label: Option<String>, // "label"
    pub post_id: Option<i64>, // "post_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CreateDocRow {
    pub doc_id: Option<String>, // "doc_id"
    pub title: Option<String>, // "title"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CreateLineRow {
    pub line_no: Option<i64>, // "line_no"
    pub order_id: Option<i64>, // "order_id"
    pub sku: Option<String>, // "sku"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CreateTagsReturningRow {
    pub id: Option<i64>, // "id"
    pub label: Option<String>, // "label"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CreateTagsReturningRecord {
    pub id: Option<i64>, // "id"
    pub label: Option<String>, // "label"
    pub post_id: Option<i64>, // "post_id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RelabelTagsReturningRow {
    pub id: Option<i64>, // "id"
    pub label: Option<String>, // "label"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RelabelTagsReturningRecord {
    pub id: Option<i64>, // "id"
    pub label: Option<String>, // "label"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RemoveTagsReturningRow {
    pub id: Option<i64>, // "id"
    pub label: Option<String>, // "label"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct RenameNotesRecord {
    pub body: Option<String>, // "body"
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct CreateStampsRecord {
    pub at: Option<String>, // "at"
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct MoveStampsRecord {
    pub at: Option<String>, // "at"
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct StampsAtRow {
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
#[derive(Clone, Default)]
#[allow(dead_code)]
pub struct StampsInRow {
    pub id: Option<i64>, // "id"
}

#[rustfmt::skip]
pub async fn posts(authorId: i64) -> Result<Vec<PostsRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id = ? ORDER BY id ASC", &rt::READ, &["id", "author_id", "title", "status", "created_at"], &[&authorId], |row| {
        let author_id = row.opt_int(1, "PostsRow", "author_id")?;
        let created_at = row.opt_string(4, "PostsRow", "created_at")?;
        let id = row.opt_int(0, "PostsRow", "id")?;
        let status = row.opt_string(3, "PostsRow", "status")?;
        let title = row.opt_string(2, "PostsRow", "title")?;
        let item = PostsRow { author_id, created_at, id, status, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn postsTop() -> Result<Vec<PostsTopRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, author_id, title, status, created_at FROM conf_posts ORDER BY id ASC LIMIT 2", &rt::READ, &["id", "author_id", "title", "status", "created_at"], &[], |row| {
        let author_id = row.opt_int(1, "PostsTopRow", "author_id")?;
        let created_at = row.opt_string(4, "PostsTopRow", "created_at")?;
        let id = row.opt_int(0, "PostsTopRow", "id")?;
        let status = row.opt_string(3, "PostsTopRow", "status")?;
        let title = row.opt_string(2, "PostsTopRow", "title")?;
        let item = PostsTopRow { author_id, created_at, id, status, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn page(limit: i64, offset: i64) -> Result<Vec<PageRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, title FROM conf_posts ORDER BY id ASC LIMIT ? OFFSET ?", &rt::READ, &["id", "title"], &[&limit, &offset], |row| {
        let id = row.opt_int(0, "PageRow", "id")?;
        let title = row.opt_string(1, "PageRow", "title")?;
        let item = PageRow { id, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn postsByIds(ids: Vec<i64>) -> Result<Vec<PostsByIdsRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, title FROM conf_posts WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "title"], &[&ids], |row| {
        let id = row.opt_int(0, "PostsByIdsRow", "id")?;
        let title = row.opt_string(1, "PostsByIdsRow", "title")?;
        let item = PostsByIdsRow { id, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn feed(authorId: i64, status: Option<String>, since: Option<String>) -> Result<Vec<FeedRow>, BehaviorError> {
    let (text_n0, params_n0) = rt::dynamic_where("SELECT id, author_id, title, status FROM conf_posts WHERE author_id = ?", &[&authorId], &[(status.is_none(), "status = ?", &[&status]), (since.is_none(), "created_at >= ?", &[&since])], "AND", " ORDER BY id ASC", &[]);
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query(&text_n0, &rt::READ, &["id", "author_id", "title", "status"], &params_n0, |row| {
        let author_id = row.opt_int(1, "FeedRow", "author_id")?;
        let id = row.opt_int(0, "FeedRow", "id")?;
        let status = row.opt_string(3, "FeedRow", "status")?;
        let title = row.opt_string(2, "FeedRow", "title")?;
        let item = FeedRow { author_id, id, status, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn pagedFeed(authorId: i64, minId: Option<i64>, status: Option<String>, limit: i64, offset: i64) -> Result<Vec<PagedFeedRow>, BehaviorError> {
    let (text_n0, params_n0) = rt::dynamic_where("SELECT id, author_id, title, status FROM conf_posts WHERE author_id = ?", &[&authorId], &[(minId.is_none(), "id >= ?", &[&minId]), (status.is_none(), "status = ?", &[&status])], "AND", " ORDER BY id ASC LIMIT ? OFFSET ?", &[&limit, &offset]);
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query(&text_n0, &rt::READ, &["id", "author_id", "title", "status"], &params_n0, |row| {
        let author_id = row.opt_int(1, "PagedFeedRow", "author_id")?;
        let id = row.opt_int(0, "PagedFeedRow", "id")?;
        let status = row.opt_string(3, "PagedFeedRow", "status")?;
        let title = row.opt_string(2, "PagedFeedRow", "title")?;
        let item = PagedFeedRow { author_id, id, status, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn optionalOnlyFeed(authorId: Option<i64>, status: Option<String>) -> Result<Vec<OptionalOnlyFeedRow>, BehaviorError> {
    let (text_n0, params_n0) = rt::dynamic_where("SELECT id, author_id, status FROM conf_posts", &[], &[(authorId.is_none(), "author_id = ?", &[&authorId]), (status.is_none(), "status = ?", &[&status])], "WHERE", " ORDER BY id ASC", &[]);
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query(&text_n0, &rt::READ, &["id", "author_id", "status"], &params_n0, |row| {
        let author_id = row.opt_int(1, "OptionalOnlyFeedRow", "author_id")?;
        let id = row.opt_int(0, "OptionalOnlyFeedRow", "id")?;
        let status = row.opt_string(2, "OptionalOnlyFeedRow", "status")?;
        let item = OptionalOnlyFeedRow { author_id, id, status };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn quotedOrderFeed(authorId: i64, minId: Option<i64>, limit: i64) -> Result<Vec<QuotedOrderFeedRow>, BehaviorError> {
    let (text_n0, params_n0) = rt::dynamic_where("SELECT id, author_id, status, title FROM conf_posts WHERE author_id = ?", &[&authorId], &[(minId.is_none(), "id >= ?", &[&minId])], "AND", " ORDER BY CASE WHEN status = '?' THEN 0 ELSE 1 END, id ASC LIMIT ?", &[&limit]);
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query(&text_n0, &rt::READ, &["id", "author_id", "status", "title"], &params_n0, |row| {
        let author_id = row.opt_int(1, "QuotedOrderFeedRow", "author_id")?;
        let id = row.opt_int(0, "QuotedOrderFeedRow", "id")?;
        let status = row.opt_string(2, "QuotedOrderFeedRow", "status")?;
        let title = row.opt_string(3, "QuotedOrderFeedRow", "title")?;
        let item = QuotedOrderFeedRow { author_id, id, status, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn quotedWhereOrderFeed(status: Option<String>) -> Result<Vec<QuotedWhereOrderFeedRow>, BehaviorError> {
    let (text_n0, params_n0) = rt::dynamic_where("SELECT id, status, title FROM conf_posts", &[], &[(status.is_none(), "status = ?", &[&status])], "WHERE", " ORDER BY CASE WHEN title = ' WHERE ' THEN 0 ELSE 1 END, id ASC", &[]);
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query(&text_n0, &rt::READ, &["id", "status", "title"], &params_n0, |row| {
        let id = row.opt_int(0, "QuotedWhereOrderFeedRow", "id")?;
        let status = row.opt_string(1, "QuotedWhereOrderFeedRow", "status")?;
        let title = row.opt_string(2, "QuotedWhereOrderFeedRow", "title")?;
        let item = QuotedWhereOrderFeedRow { id, status, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn viewFeed(status: Option<String>) -> Result<Vec<ViewFeedRow>, BehaviorError> {
    let (text_n0, params_n0) = rt::dynamic_where("WITH derived AS (SELECT id, author_id, title, status, created_at FROM conf_posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 2) SELECT id, author_id, status, title FROM derived", &[], &[(status.is_none(), "status = ?", &[&status])], "WHERE", " ORDER BY id ASC", &[]);
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query(&text_n0, &rt::READ, &["id", "author_id", "status", "title"], &params_n0, |row| {
        let author_id = row.opt_int(1, "ViewFeedRow", "author_id")?;
        let id = row.opt_int(0, "ViewFeedRow", "id")?;
        let status = row.opt_string(2, "ViewFeedRow", "status")?;
        let title = row.opt_string(3, "ViewFeedRow", "title")?;
        let item = ViewFeedRow { author_id, id, status, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn usersWithPosts() -> Result<Vec<UsersWithPostsRow>, BehaviorError> {
    let mut conf_users = Vec::new();
    let mut conf_users_keys = Vec::new();
    let mut conf_users_by_key: HashMap<i64, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, name FROM conf_users ORDER BY id ASC", &rt::READ, &["id", "name"], &[], |row| {
        let id = row.opt_int(0, "UsersWithPostsRow", "id")?;
        let name = row.opt_string(1, "UsersWithPostsRow", "name")?;
        let item = UsersWithPostsRow { id, name, posts: Vec::new() };
        if let Some(v0) = item.id {
            let key = v0;
            match conf_users_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    conf_users_keys.push(*slot.key());
                    slot.insert((conf_users.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(conf_users.len()),
            }
        }
        conf_users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if conf_users_keys.is_empty() { return Ok(conf_users); }
    let mut posts_keys = Vec::new();
    let mut posts_by_key: HashMap<i64, ((usize, usize), Vec<(usize, usize)>)> = HashMap::new();
    rt::query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "author_id", "title", "status", "created_at"], &[&conf_users_keys], |row| {
        let author_id = row.opt_int(1, "UsersWithPostsRow_posts", "author_id")?;
        let created_at = row.opt_string(4, "UsersWithPostsRow_posts", "created_at")?;
        let id = row.opt_int(0, "UsersWithPostsRow_posts", "id")?;
        let status = row.opt_string(3, "UsersWithPostsRow_posts", "status")?;
        let title = row.opt_string(2, "UsersWithPostsRow_posts", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = conf_users_by_key.get(&k0) else { return Ok(()); };
        let item = UsersWithPostsRow_posts { author_id, created_at, id, status, title, tags: Vec::new() };
        let mut attach = |p0: usize, item: UsersWithPostsRow_posts| {
            let target = &mut conf_users[p0].posts;
            if let Some(v0) = item.id {
                let key = v0;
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
    if posts_keys.is_empty() { return Ok(conf_users); }
    rt::query("SELECT id, post_id, label FROM conf_tags WHERE post_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "post_id", "label"], &[&posts_keys], |row| {
        let id = row.opt_int(0, "UsersWithPostsRow_posts_tags", "id")?;
        let label = row.opt_string(2, "UsersWithPostsRow_posts_tags", "label")?;
        let post_id = row.opt_int(1, "UsersWithPostsRow_posts_tags", "post_id")?;
        let Some(k0) = post_id else { return Ok(()); };
        let Some((first, rest)) = posts_by_key.get(&k0) else { return Ok(()); };
        let item = UsersWithPostsRow_posts_tags { id, label, post_id };
        let mut attach = |(p0, p1): (usize, usize), item: UsersWithPostsRow_posts_tags| {
            let target = &mut conf_users[p0].posts[p1].tags;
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
    Ok(conf_users)
}

#[rustfmt::skip]
pub async fn racksWithBins(siteId: i64) -> Result<Vec<RacksWithBinsRow>, BehaviorError> {
    let mut conf_racks = Vec::new();
    let mut conf_racks_keys = Vec::new();
    let mut conf_racks_by_key: HashMap<(i64, i64), (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT site_id, rack_no FROM conf_racks WHERE site_id = ? ORDER BY rack_no ASC", &rt::READ, &["site_id", "rack_no"], &[&siteId], |row| {
        let rack_no = row.opt_int(1, "RacksWithBinsRow", "rack_no")?;
        let site_id = row.opt_int(0, "RacksWithBinsRow", "site_id")?;
        let item = RacksWithBinsRow { rack_no, site_id, bins: Vec::new() };
        if let (Some(v0), Some(v1)) = (item.site_id, item.rack_no) {
            let key = (v0, v1);
            match conf_racks_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    conf_racks_keys.push(*slot.key());
                    slot.insert((conf_racks.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(conf_racks.len()),
            }
        }
        conf_racks.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if conf_racks_keys.is_empty() { return Ok(conf_racks); }
    let mut bins_keys = Vec::new();
    let mut bins_by_key: HashMap<(i64, i64), ((usize, usize), Vec<(usize, usize)>)> = HashMap::new();
    rt::query("SELECT site_id, bin_no, rack_no FROM conf_bins WHERE (conf_bins.site_id, conf_bins.rack_no) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY bin_no ASC", &rt::READ, &["site_id", "bin_no", "rack_no"], &[&conf_racks_keys], |row| {
        let bin_no = row.opt_int(1, "RacksWithBinsRow_bins", "bin_no")?;
        let rack_no = row.opt_int(2, "RacksWithBinsRow_bins", "rack_no")?;
        let site_id = row.opt_int(0, "RacksWithBinsRow_bins", "site_id")?;
        let (Some(k0), Some(k1)) = (site_id, rack_no) else { return Ok(()); };
        let Some((first, rest)) = conf_racks_by_key.get(&(k0, k1)) else { return Ok(()); };
        let item = RacksWithBinsRow_bins { bin_no, rack_no, site_id, items: Vec::new() };
        let mut attach = |p0: usize, item: RacksWithBinsRow_bins| {
            let target = &mut conf_racks[p0].bins;
            if let (Some(v0), Some(v1)) = (item.site_id, item.bin_no) {
                let key = (v0, v1);
                match bins_by_key.entry(key) {
                    Entry::Vacant(slot) => {
                        bins_keys.push(*slot.key());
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
    if bins_keys.is_empty() { return Ok(conf_racks); }
    rt::query("SELECT site_id, item_no, bin_no FROM conf_items WHERE (conf_items.site_id, conf_items.bin_no) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY item_no ASC", &rt::READ, &["site_id", "item_no", "bin_no"], &[&bins_keys], |row| {
        let bin_no = row.opt_int(2, "RacksWithBinsRow_bins_items", "bin_no")?;
        let item_no = row.opt_int(1, "RacksWithBinsRow_bins_items", "item_no")?;
        let site_id = row.opt_int(0, "RacksWithBinsRow_bins_items", "site_id")?;
        let (Some(k0), Some(k1)) = (site_id, bin_no) else { return Ok(()); };
        let Some((first, rest)) = bins_by_key.get(&(k0, k1)) else { return Ok(()); };
        let item = RacksWithBinsRow_bins_items { bin_no, item_no, site_id };
        let mut attach = |(p0, p1): (usize, usize), item: RacksWithBinsRow_bins_items| {
            let target = &mut conf_racks[p0].bins[p1].items;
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
    Ok(conf_racks)
}

#[rustfmt::skip]
pub async fn postsWithAuthor() -> Result<Vec<PostsWithAuthorRow>, BehaviorError> {
    let mut conf_posts = Vec::new();
    let mut conf_posts_keys = Vec::new();
    let mut conf_posts_by_key: HashMap<i64, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, author_id, title, status, created_at FROM conf_posts ORDER BY id ASC", &rt::READ, &["id", "author_id", "title", "status", "created_at"], &[], |row| {
        let author_id = row.opt_int(1, "PostsWithAuthorRow", "author_id")?;
        let created_at = row.opt_string(4, "PostsWithAuthorRow", "created_at")?;
        let id = row.opt_int(0, "PostsWithAuthorRow", "id")?;
        let status = row.opt_string(3, "PostsWithAuthorRow", "status")?;
        let title = row.opt_string(2, "PostsWithAuthorRow", "title")?;
        let item = PostsWithAuthorRow { author_id, created_at, id, status, title, author: None };
        if let Some(v0) = item.author_id {
            let key = v0;
            match conf_posts_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    conf_posts_keys.push(*slot.key());
                    slot.insert((conf_posts.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(conf_posts.len()),
            }
        }
        conf_posts.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if conf_posts_keys.is_empty() { return Ok(conf_posts); }
    rt::query("SELECT id, name, post_count FROM conf_users WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)", &rt::READ, &["id", "name", "post_count"], &[&conf_posts_keys], |row| {
        let id = row.opt_int(0, "PostsWithAuthorRow_author", "id")?;
        let name = row.opt_string(1, "PostsWithAuthorRow_author", "name")?;
        let post_count = row.opt_int(2, "PostsWithAuthorRow_author", "post_count")?;
        let Some(k0) = id else { return Ok(()); };
        let Some((first, rest)) = conf_posts_by_key.get(&k0) else { return Ok(()); };
        let item = PostsWithAuthorRow_author { id, name, post_count };
        let mut attach = |p0: usize, item: PostsWithAuthorRow_author| {
            let target = &mut conf_posts[p0].author;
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
    Ok(conf_posts)
}

#[rustfmt::skip]
pub async fn notes() -> Result<Vec<NotesRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, author_id, body, archived FROM conf_notes WHERE (archived = ?) ORDER BY id ASC", &rt::READ, &["id", "author_id", "body", "archived"], &[&0_i64], |row| {
        let archived = row.opt_int(3, "NotesRow", "archived")?;
        let author_id = row.opt_int(1, "NotesRow", "author_id")?;
        let body = row.opt_string(2, "NotesRow", "body")?;
        let id = row.opt_int(0, "NotesRow", "id")?;
        let item = NotesRow { archived, author_id, body, id };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn notesByAuthor(authorId: i64) -> Result<Vec<NotesByAuthorRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, author_id, body, archived FROM conf_notes WHERE author_id = ? AND (archived = ?) ORDER BY id ASC", &rt::READ, &["id", "author_id", "body", "archived"], &[&authorId, &0_i64], |row| {
        let archived = row.opt_int(3, "NotesByAuthorRow", "archived")?;
        let author_id = row.opt_int(1, "NotesByAuthorRow", "author_id")?;
        let body = row.opt_string(2, "NotesByAuthorRow", "body")?;
        let id = row.opt_int(0, "NotesByAuthorRow", "id")?;
        let item = NotesByAuthorRow { archived, author_id, body, id };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn usersWithFilteredRelations() -> Result<Vec<UsersWithFilteredRelationsRow>, BehaviorError> {
    let mut conf_users = Vec::new();
    let mut conf_users_keys = Vec::new();
    let mut conf_users_by_key: HashMap<i64, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, name FROM conf_users ORDER BY id ASC", &rt::READ, &["id", "name"], &[], |row| {
        let id = row.opt_int(0, "UsersWithFilteredRelationsRow", "id")?;
        let name = row.opt_string(1, "UsersWithFilteredRelationsRow", "name")?;
        let item = UsersWithFilteredRelationsRow { id, name, livePosts: Vec::new(), notes: Vec::new(), latestNote: Vec::new() };
        if let Some(v0) = item.id {
            let key = v0;
            match conf_users_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    conf_users_keys.push(*slot.key());
                    slot.insert((conf_users.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(conf_users.len()),
            }
        }
        conf_users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if conf_users_keys.is_empty() { return Ok(conf_users); }
    rt::query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND status = ? ORDER BY id ASC", &rt::READ, &["id", "author_id", "title", "status", "created_at"], &[&conf_users_keys, &"live"], |row| {
        let author_id = row.opt_int(1, "UsersWithFilteredRelationsRow_livePosts", "author_id")?;
        let created_at = row.opt_string(4, "UsersWithFilteredRelationsRow_livePosts", "created_at")?;
        let id = row.opt_int(0, "UsersWithFilteredRelationsRow_livePosts", "id")?;
        let status = row.opt_string(3, "UsersWithFilteredRelationsRow_livePosts", "status")?;
        let title = row.opt_string(2, "UsersWithFilteredRelationsRow_livePosts", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = conf_users_by_key.get(&k0) else { return Ok(()); };
        let item = UsersWithFilteredRelationsRow_livePosts { author_id, created_at, id, status, title };
        let mut attach = |p0: usize, item: UsersWithFilteredRelationsRow_livePosts| {
            let target = &mut conf_users[p0].livePosts;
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
    rt::query("SELECT id, author_id, body, archived FROM conf_notes WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?) ORDER BY id ASC", &rt::READ, &["id", "author_id", "body", "archived"], &[&conf_users_keys, &0_i64], |row| {
        let archived = row.opt_int(3, "UsersWithFilteredRelationsRow_notes", "archived")?;
        let author_id = row.opt_int(1, "UsersWithFilteredRelationsRow_notes", "author_id")?;
        let body = row.opt_string(2, "UsersWithFilteredRelationsRow_notes", "body")?;
        let id = row.opt_int(0, "UsersWithFilteredRelationsRow_notes", "id")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = conf_users_by_key.get(&k0) else { return Ok(()); };
        let item = UsersWithFilteredRelationsRow_notes { archived, author_id, body, id };
        let mut attach = |p0: usize, item: UsersWithFilteredRelationsRow_notes| {
            let target = &mut conf_users[p0].notes;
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
    }).await.map_err(|e| op_failed("n5", "fail", e))??;
    rt::query("WITH ranked AS (SELECT id, author_id, body, archived, ROW_NUMBER() OVER (PARTITION BY author_id ORDER BY id DESC) AS _rn FROM conf_notes WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?)) SELECT id, author_id, body, archived FROM ranked WHERE _rn <= 1", &rt::READ, &["id", "author_id", "body", "archived"], &[&conf_users_keys, &0_i64], |row| {
        let archived = row.opt_int(3, "UsersWithFilteredRelationsRow_latestNote", "archived")?;
        let author_id = row.opt_int(1, "UsersWithFilteredRelationsRow_latestNote", "author_id")?;
        let body = row.opt_string(2, "UsersWithFilteredRelationsRow_latestNote", "body")?;
        let id = row.opt_int(0, "UsersWithFilteredRelationsRow_latestNote", "id")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = conf_users_by_key.get(&k0) else { return Ok(()); };
        let item = UsersWithFilteredRelationsRow_latestNote { archived, author_id, body, id };
        let mut attach = |p0: usize, item: UsersWithFilteredRelationsRow_latestNote| {
            let target = &mut conf_users[p0].latestNote;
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
    }).await.map_err(|e| op_failed("n8", "fail", e))??;
    Ok(conf_users)
}

#[rustfmt::skip]
pub async fn usersWithCappedPosts() -> Result<Vec<UsersWithCappedPostsRow>, BehaviorError> {
    let mut conf_users = Vec::new();
    let mut conf_users_keys = Vec::new();
    let mut conf_users_by_key: HashMap<i64, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, name FROM conf_users ORDER BY id ASC", &rt::READ, &["id", "name"], &[], |row| {
        let id = row.opt_int(0, "UsersWithCappedPostsRow", "id")?;
        let name = row.opt_string(1, "UsersWithCappedPostsRow", "name")?;
        let item = UsersWithCappedPostsRow { id, name, cappedPosts: Vec::new() };
        if let Some(v0) = item.id {
            let key = v0;
            match conf_users_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    conf_users_keys.push(*slot.key());
                    slot.insert((conf_users.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(conf_users.len()),
            }
        }
        conf_users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if conf_users_keys.is_empty() { return Ok(conf_users); }
    rt::query_relation("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "author_id", "title", "status", "created_at"], &[&conf_users_keys], 2, Some("conf_posts"), "cappedPosts", |row| {
        let author_id = row.opt_int(1, "UsersWithCappedPostsRow_cappedPosts", "author_id")?;
        let created_at = row.opt_string(4, "UsersWithCappedPostsRow_cappedPosts", "created_at")?;
        let id = row.opt_int(0, "UsersWithCappedPostsRow_cappedPosts", "id")?;
        let status = row.opt_string(3, "UsersWithCappedPostsRow_cappedPosts", "status")?;
        let title = row.opt_string(2, "UsersWithCappedPostsRow_cappedPosts", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = conf_users_by_key.get(&k0) else { return Ok(()); };
        let item = UsersWithCappedPostsRow_cappedPosts { author_id, created_at, id, status, title };
        let mut attach = |p0: usize, item: UsersWithCappedPostsRow_cappedPosts| {
            let target = &mut conf_users[p0].cappedPosts;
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
    Ok(conf_users)
}

#[rustfmt::skip]
pub async fn usersWithUncappedPosts() -> Result<Vec<UsersWithUncappedPostsRow>, BehaviorError> {
    let mut conf_users = Vec::new();
    let mut conf_users_keys = Vec::new();
    let mut conf_users_by_key: HashMap<i64, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, name FROM conf_users ORDER BY id ASC", &rt::READ, &["id", "name"], &[], |row| {
        let id = row.opt_int(0, "UsersWithUncappedPostsRow", "id")?;
        let name = row.opt_string(1, "UsersWithUncappedPostsRow", "name")?;
        let item = UsersWithUncappedPostsRow { id, name, uncappedPosts: Vec::new() };
        if let Some(v0) = item.id {
            let key = v0;
            match conf_users_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    conf_users_keys.push(*slot.key());
                    slot.insert((conf_users.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(conf_users.len()),
            }
        }
        conf_users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if conf_users_keys.is_empty() { return Ok(conf_users); }
    rt::query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id", "author_id", "title", "status", "created_at"], &[&conf_users_keys], |row| {
        let author_id = row.opt_int(1, "UsersWithUncappedPostsRow_uncappedPosts", "author_id")?;
        let created_at = row.opt_string(4, "UsersWithUncappedPostsRow_uncappedPosts", "created_at")?;
        let id = row.opt_int(0, "UsersWithUncappedPostsRow_uncappedPosts", "id")?;
        let status = row.opt_string(3, "UsersWithUncappedPostsRow_uncappedPosts", "status")?;
        let title = row.opt_string(2, "UsersWithUncappedPostsRow_uncappedPosts", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = conf_users_by_key.get(&k0) else { return Ok(()); };
        let item = UsersWithUncappedPostsRow_uncappedPosts { author_id, created_at, id, status, title };
        let mut attach = |p0: usize, item: UsersWithUncappedPostsRow_uncappedPosts| {
            let target = &mut conf_users[p0].uncappedPosts;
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
    Ok(conf_users)
}

#[rustfmt::skip]
pub async fn usersWithTopPosts() -> Result<Vec<UsersWithTopPostsRow>, BehaviorError> {
    let mut conf_users = Vec::new();
    let mut conf_users_keys = Vec::new();
    let mut conf_users_by_key: HashMap<i64, (usize, Vec<usize>)> = HashMap::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, name FROM conf_users ORDER BY id ASC", &rt::READ, &["id", "name"], &[], |row| {
        let id = row.opt_int(0, "UsersWithTopPostsRow", "id")?;
        let name = row.opt_string(1, "UsersWithTopPostsRow", "name")?;
        let item = UsersWithTopPostsRow { id, name, topPosts: Vec::new() };
        if let Some(v0) = item.id {
            let key = v0;
            match conf_users_by_key.entry(key) {
                Entry::Vacant(slot) => {
                    conf_users_keys.push(*slot.key());
                    slot.insert((conf_users.len(), Vec::new()));
                }
                Entry::Occupied(mut slot) => slot.get_mut().1.push(conf_users.len()),
            }
        }
        conf_users.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    if conf_users_keys.is_empty() { return Ok(conf_users); }
    rt::query("WITH ranked AS (SELECT id, author_id, title, status, created_at, ROW_NUMBER() OVER (PARTITION BY author_id ORDER BY id ASC) AS _rn FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)) SELECT id, author_id, title, status, created_at FROM ranked WHERE _rn <= 1", &rt::READ, &["id", "author_id", "title", "status", "created_at"], &[&conf_users_keys], |row| {
        let author_id = row.opt_int(1, "UsersWithTopPostsRow_topPosts", "author_id")?;
        let created_at = row.opt_string(4, "UsersWithTopPostsRow_topPosts", "created_at")?;
        let id = row.opt_int(0, "UsersWithTopPostsRow_topPosts", "id")?;
        let status = row.opt_string(3, "UsersWithTopPostsRow_topPosts", "status")?;
        let title = row.opt_string(2, "UsersWithTopPostsRow_topPosts", "title")?;
        let Some(k0) = author_id else { return Ok(()); };
        let Some((first, rest)) = conf_users_by_key.get(&k0) else { return Ok(()); };
        let item = UsersWithTopPostsRow_topPosts { author_id, created_at, id, status, title };
        let mut attach = |p0: usize, item: UsersWithTopPostsRow_topPosts| {
            let target = &mut conf_users[p0].topPosts;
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
    Ok(conf_users)
}

#[rustfmt::skip]
pub async fn createPost(id: Option<i64>, authorId: Option<i64>, title: Option<String>, status: Option<String>, createdAt: Option<String>) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("INSERT INTO conf_posts (author_id, created_at, id, status, title) VALUES (?, ?, ?, ?, ?)", &rt::WRITE, &[&authorId, &createdAt, &id, &status, &title]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn renamePost(title: Option<String>, id: i64) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("UPDATE conf_posts SET title = ? WHERE id = ?", &rt::WRITE, &[&title, &id]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn removePost(id: i64) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("DELETE FROM conf_posts WHERE id = ?", &rt::WRITE, &[&id]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn createPostReturning(id: Option<i64>, authorId: Option<i64>, title: Option<String>, status: Option<String>, createdAt: Option<String>) -> Result<CreatePostReturningRow, BehaviorError> {
    rt::query_one("INSERT INTO conf_posts (author_id, created_at, id, status, title) VALUES (?, ?, ?, ?, ?) RETURNING id, title /*scp:pk=id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["id", "title"], &[&authorId, &createdAt, &id, &status, &title], |row| {
        let id = row.opt_int(0, "CreatePostReturningRow", "id")?;
        let title = row.opt_string(1, "CreatePostReturningRow", "title")?;
        Ok(CreatePostReturningRow { id, title })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn renamePostReturning(title: Option<String>, id: i64) -> Result<Option<RenamePostReturningRow>, BehaviorError> {
    rt::query_opt("UPDATE conf_posts SET title = ? WHERE id = ? RETURNING id, title /*scp:pk=id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["id", "title"], &[&title, &id], |row| {
        let id = row.opt_int(0, "RenamePostReturningRow", "id")?;
        let title = row.opt_string(1, "RenamePostReturningRow", "title")?;
        Ok(RenamePostReturningRow { id, title })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn removePostReturning(id: i64) -> Result<Option<RemovePostReturningRow>, BehaviorError> {
    rt::query_opt("DELETE FROM conf_posts WHERE id = ? RETURNING id, title /*scp:pk=id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["id", "title"], &[&id], |row| {
        let id = row.opt_int(0, "RemovePostReturningRow", "id")?;
        let title = row.opt_string(1, "RemovePostReturningRow", "title")?;
        Ok(RemovePostReturningRow { id, title })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn restatusPostsReturning(status: Option<String>, authorId: i64) -> Result<Vec<RestatusPostsReturningRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("UPDATE conf_posts SET status = ? WHERE author_id = ? RETURNING id, status /*scp:pk=id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["id", "status"], &[&status, &authorId], |row| {
        let id = row.opt_int(0, "RestatusPostsReturningRow", "id")?;
        let status = row.opt_string(1, "RestatusPostsReturningRow", "status")?;
        let item = RestatusPostsReturningRow { id, status };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn removePostsByAuthorReturning(authorId: i64) -> Result<Vec<RemovePostsByAuthorReturningRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("DELETE FROM conf_posts WHERE author_id = ? RETURNING id, title /*scp:pk=id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["id", "title"], &[&authorId], |row| {
        let id = row.opt_int(0, "RemovePostsByAuthorReturningRow", "id")?;
        let title = row.opt_string(1, "RemovePostsByAuthorReturningRow", "title")?;
        let item = RemovePostsByAuthorReturningRow { id, title };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn typedRows() -> Result<Vec<TypedRowsRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id, ts, flag, label FROM conf_typed ORDER BY id ASC", &rt::READ, &["id", "ts", "flag", "label"], &[], |row| {
        let flag = row.opt_int(2, "TypedRowsRow", "flag")?;
        let id = row.opt_int(0, "TypedRowsRow", "id")?;
        let label = row.opt_string(3, "TypedRowsRow", "label")?;
        let ts = row.opt_string(1, "TypedRowsRow", "ts")?;
        let item = TypedRowsRow { flag, id, label, ts };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn createTags(rows: Vec<CreateTagsRecord>) -> Result<WriteSummary, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.opt_int("id", r.id); w.opt_int("post_id", r.post_id); w.opt_text("label", r.label.as_deref()); });
    let written = rt::run("INSERT INTO conf_tags (id, label, post_id) SELECT CAST(jt.id AS DECIMAL(65,30)), JSON_UNQUOTE(jt.label), CAST(jt.post_id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(id JSON PATH '$.id', label JSON PATH '$.label', post_id JSON PATH '$.post_id')) jt", &rt::WRITE, &[&encoded_n0_value0]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn removeTags(ids: Vec<i64>) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("DELETE FROM conf_tags WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)", &rt::WRITE, &[&ids]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn createDoc(docId: Option<String>, title: Option<String>) -> Result<CreateDocRow, BehaviorError> {
    rt::query_one("INSERT INTO conf_docs (doc_id, title) VALUES (?, ?) RETURNING doc_id, title /*scp:pk=doc_id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["doc_id", "title"], &[&docId, &title], |row| {
        let doc_id = row.opt_string(0, "CreateDocRow", "doc_id")?;
        let title = row.opt_string(1, "CreateDocRow", "title")?;
        Ok(CreateDocRow { doc_id, title })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn createLine(orderId: Option<i64>, lineNo: Option<i64>, sku: Option<String>) -> Result<CreateLineRow, BehaviorError> {
    rt::query_one("INSERT INTO conf_lines (line_no, order_id, sku) VALUES (?, ?, ?) RETURNING order_id, line_no, sku /*scp:pk=order_id,line_no;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["order_id", "line_no", "sku"], &[&lineNo, &orderId, &sku], |row| {
        let line_no = row.opt_int(1, "CreateLineRow", "line_no")?;
        let order_id = row.opt_int(0, "CreateLineRow", "order_id")?;
        let sku = row.opt_string(2, "CreateLineRow", "sku")?;
        Ok(CreateLineRow { line_no, order_id, sku })
    }).await.map_err(|e| op_failed("n0", "fail", e))?
}

#[rustfmt::skip]
pub async fn createTagsReturning(rows: Vec<CreateTagsReturningRecord>) -> Result<Vec<CreateTagsReturningRow>, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.opt_int("id", r.id); w.opt_int("post_id", r.post_id); w.opt_text("label", r.label.as_deref()); });
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("INSERT INTO conf_tags (id, label, post_id) SELECT CAST(jt.id AS DECIMAL(65,30)), JSON_UNQUOTE(jt.label), CAST(jt.post_id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(id JSON PATH '$.id', label JSON PATH '$.label', post_id JSON PATH '$.post_id')) jt RETURNING id, label /*scp:pk=id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["id", "label"], &[&encoded_n0_value0], |row| {
        let id = row.opt_int(0, "CreateTagsReturningRow", "id")?;
        let label = row.opt_string(1, "CreateTagsReturningRow", "label")?;
        let item = CreateTagsReturningRow { id, label };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn relabelTagsReturning(rows: Vec<RelabelTagsReturningRecord>) -> Result<Vec<RelabelTagsReturningRow>, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.opt_int("id", r.id); w.opt_text("label", r.label.as_deref()); });
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("UPDATE conf_tags AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', label JSON PATH '$.label')) AS v ON u.id = v.id SET u.label = JSON_UNQUOTE(v.label) RETURNING id, label /*scp:pk=id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["id", "label"], &[&encoded_n0_value0], |row| {
        let id = row.opt_int(0, "RelabelTagsReturningRow", "id")?;
        let label = row.opt_string(1, "RelabelTagsReturningRow", "label")?;
        let item = RelabelTagsReturningRow { id, label };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn removeTagsReturning(ids: Vec<i64>) -> Result<Vec<RemoveTagsReturningRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("DELETE FROM conf_tags WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) RETURNING id, label /*scp:pk=id;ai=*/", &rt::Options { write: true, ..rt::WRITE }, &["id", "label"], &[&ids], |row| {
        let id = row.opt_int(0, "RemoveTagsReturningRow", "id")?;
        let label = row.opt_string(1, "RemoveTagsReturningRow", "label")?;
        let item = RemoveTagsReturningRow { id, label };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn renameNote(body: Option<String>, id: i64) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("UPDATE conf_notes SET body = ? WHERE id = ? AND (archived = ?)", &rt::WRITE, &[&body, &id, &0_i64]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn removeNote(id: i64) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("DELETE FROM conf_notes WHERE id = ? AND (archived = ?)", &rt::WRITE, &[&id, &0_i64]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn removeNotes(ids: Vec<i64>) -> Result<WriteSummary, BehaviorError> {
    let written = rt::run("DELETE FROM conf_notes WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?)", &rt::WRITE, &[&ids, &0_i64]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn renameNotes(rows: Vec<RenameNotesRecord>) -> Result<WriteSummary, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.opt_int("id", r.id); w.opt_text("body", r.body.as_deref()); });
    let written = rt::run("UPDATE conf_notes AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', body JSON PATH '$.body')) AS v ON u.id = v.id SET u.body = JSON_UNQUOTE(v.body) WHERE (u.archived = ?)", &rt::WRITE, &[&encoded_n0_value0, &0_i64]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn createStamps(rows: Vec<CreateStampsRecord>) -> Result<WriteSummary, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.opt_int("id", r.id); w.opt_text("at", r.at.as_deref()); });
    let written = rt::run("INSERT INTO conf_stamps (at, id) SELECT JSON_UNQUOTE(jt.at), CAST(jt.id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(at JSON PATH '$.at', id JSON PATH '$.id')) jt", &rt::WRITE, &[&encoded_n0_value0]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn moveStamps(rows: Vec<MoveStampsRecord>) -> Result<WriteSummary, BehaviorError> {
    let encoded_n0_value0 = rt::json_rows(&rows, |w, r| { w.opt_int("id", r.id); w.opt_text("at", r.at.as_deref()); });
    let written = rt::run("UPDATE conf_stamps AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', at JSON PATH '$.at')) AS v ON u.id = v.id SET u.at = JSON_UNQUOTE(v.at)", &rt::WRITE, &[&encoded_n0_value0]).await.map_err(|e| op_failed("n0", "fail", e))?;
    Ok(WriteSummary { changes: written.changes, lastInsertRowid: written.last_insert_rowid })
}

#[rustfmt::skip]
pub async fn stampsAt(at: String) -> Result<Vec<StampsAtRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id FROM conf_stamps WHERE at = ? ORDER BY id ASC", &rt::READ, &["id"], &[&at], |row| {
        let id = row.opt_int(0, "StampsAtRow", "id")?;
        let item = StampsAtRow { id };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}

#[rustfmt::skip]
pub async fn stampsIn(times: Vec<String>) -> Result<Vec<StampsInRow>, BehaviorError> {
    let mut n0 = Vec::new();
    // The reader drains rows: statement failures and limits take priority over row errors.
    rt::query("SELECT id FROM conf_stamps WHERE at IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(?, '$[*]' COLUMNS(v JSON PATH '$')) jt) ORDER BY id ASC", &rt::READ, &["id"], &[&times], |row| {
        let id = row.opt_int(0, "StampsInRow", "id")?;
        let item = StampsInRow { id };
        n0.push(item);
        Ok(())
    }).await.map_err(|e| op_failed("n0", "fail", e))??;
    Ok(n0)
}
