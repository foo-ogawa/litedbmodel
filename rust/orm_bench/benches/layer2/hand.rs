//! The hand-written side: the same statements, results and checks, over the `postgres` crate, whose `try_get` checks the
//! type of every column, and over `sqlx` on MySQL.

use crate::layers::types::*;
use crate::layers::{text, texts, user, Operation, Value};
use crate::server::dollar;
use postgres::types::ToSql;
use postgres::{Client, Config, Error, NoTls, Row, Statement};
use sqlx::{Connection, MySqlConnection};
use std::cell::RefCell;
use std::rc::Rc;

// @implements BENCH-2
type Result<T> = std::result::Result<T, Error>;

// @implements BENCH-2
fn opt_int(r: &Row, i: usize) -> Result<Option<i64>> {
    Ok(r.try_get::<_, Option<i32>>(i)?.map(i64::from))
}
// @implements BENCH-2
fn int(r: &Row, i: usize) -> Result<i64> {
    Ok(r.try_get::<_, i32>(i)?.into())
}

// @implements BENCH-2
fn user_of(r: &Row) -> Result<User> {
    Ok(User {
        id: int(r, 0)?,
        email: r.try_get(1)?,
        name: r.try_get(2)?,
    })
}
// @implements BENCH-2
fn user_with_posts_of(r: &Row) -> Result<UserWithPosts> {
    Ok(UserWithPosts {
        id: int(r, 0)?,
        email: r.try_get(1)?,
        name: r.try_get(2)?,
        posts: Vec::new(),
    })
}
// @implements BENCH-2
fn post_of(r: &Row) -> Result<Post> {
    let created_at = r.try_get::<_, Option<chrono::NaiveDateTime>>(5)?;
    Ok(Post {
        id: int(r, 0)?,
        title: r.try_get(1)?,
        content: r.try_get(2)?,
        published: r.try_get::<_, Option<i16>>(3)?.map(i64::from),
        author_id: opt_int(r, 4)?,
        created_at: created_at.map(|at| at.format("%Y-%m-%d %H:%M:%S").to_string()),
        comments: Vec::new(),
    })
}
// @implements BENCH-2
fn comment_of(r: &Row) -> Result<Comment> {
    Ok(Comment {
        id: int(r, 0)?,
        body: r.try_get(1)?,
        post_id: opt_int(r, 2)?,
    })
}
// @implements BENCH-2
fn tenant_user_of(r: &Row) -> Result<TenantUser> {
    Ok(TenantUser {
        tenant_id: int(r, 0)?,
        user_id: int(r, 1)?,
        name: r.try_get(2)?,
        posts: Vec::new(),
    })
}
// @implements BENCH-2
fn tenant_post_of(r: &Row) -> Result<TenantPost> {
    Ok(TenantPost {
        tenant_id: int(r, 0)?,
        post_id: int(r, 1)?,
        user_id: opt_int(r, 2)?,
        title: r.try_get(3)?,
        comments: Vec::new(),
    })
}
// @implements BENCH-2
fn tenant_comment_of(r: &Row) -> Result<TenantComment> {
    Ok(TenantComment {
        tenant_id: int(r, 0)?,
        comment_id: int(r, 1)?,
        post_id: opt_int(r, 2)?,
        body: r.try_get(3)?,
    })
}

/// A connection, and what is run on it.
// @implements BENCH-2
#[derive(Clone)]
struct Db(Rc<RefCell<Client>>);

// @implements BENCH-2
impl Db {
    // @implements BENCH-2
    fn prepare(&self, sql: Vec<&str>) -> Vec<Statement> {
        let mut client = self.0.borrow_mut();
        sql.iter()
            .map(|sql| client.prepare(&dollar(sql)).unwrap())
            .collect()
    }
    /// A `T` of each row a statement reads.
    // @implements BENCH-2
    fn rows<T>(
        &self,
        sql: &Statement,
        params: &[&(dyn ToSql + Sync)],
        of: fn(&Row) -> Result<T>,
    ) -> Result<Vec<T>> {
        let read = self.0.borrow_mut().query(sql, params)?;
        let mut out = Vec::with_capacity(read.len());
        for row in &read {
            out.push(of(row)?);
        }
        Ok(out)
    }
    // @implements BENCH-2
    fn write(&self, sql: &Statement, params: &[&(dyn ToSql + Sync)]) -> Result<()> {
        let mut client = self.0.borrow_mut();
        let mut tx = client.transaction()?;
        tx.execute(sql, params)?;
        tx.commit()
    }
}

// @implements BENCH-2
fn nested_relations(db: &Db, sql: &[Statement]) -> Result<Vec<UserWithPosts>> {
    let users = db.rows(&sql[0], &[&100i64], user_with_posts_of)?;
    let ids: Vec<i64> = users.iter().map(|u| u.id).collect();
    let posts = db.rows(&sql[1], &[&ids], post_of)?;
    let ids: Vec<i64> = posts.iter().map(|p| p.id).collect();
    let comments = db.rows(&sql[2], &[&ids], comment_of)?;
    Ok(nest(users, posts, comments))
}

// @implements BENCH-2
fn composite_relations(db: &Db, sql: &[Statement]) -> Result<Vec<TenantUser>> {
    let users = db.rows(&sql[0], &[&100i64], tenant_user_of)?;
    let (tenants, ids): (Vec<_>, Vec<_>) = users.iter().map(|u| (u.tenant_id, u.user_id)).unzip();
    let posts = db.rows(&sql[1], &[&tenants, &ids], tenant_post_of)?;
    let (tenants, ids): (Vec<_>, Vec<_>) = posts.iter().map(|p| (p.tenant_id, p.post_id)).unzip();
    let comments = db.rows(&sql[2], &[&tenants, &ids], tenant_comment_of)?;
    Ok(nest_tenants(users, posts, comments))
}

// @implements BENCH-2
pub fn operations(answers: &Value, host: &str) -> [Operation; 6] {
    let client = Config::new()
        .host(host)
        .user("bench")
        .dbname("bench")
        .connect(NoTls);
    let db = Db(Rc::new(RefCell::new(client.unwrap())));
    let input = |op: &str| &answers["ops"][op]["input"];
    let email = text(&input("findUnique")["email"]);
    let created = user(input("create"));
    let records = input("createMany")["rows"].as_array().unwrap().iter();
    let new_users: Vec<(String, String)> = records.map(user).collect();
    let [find_unique, find_all, nested, composite, create, create_many] =
        crate::layers::OPS.map(|op| (db.clone(), db.prepare(texts(answers, op))));
    [
        operation!(users, {
            let (db, sql) = &find_unique;
            db.rows(&sql[0], &[&email], user_of)
                .unwrap()
                .into_iter()
                .next()
        }),
        operation!(
            users,
            find_all.0.rows(&find_all.1[0], &[], user_of).unwrap()
        ),
        operation!(nested, nested_relations(&nested.0, &nested.1).unwrap()),
        operation!(
            tenants,
            composite_relations(&composite.0, &composite.1).unwrap()
        ),
        operation!(
            nothing,
            create
                .0
                .write(&create.1[0], &[&created.0, &created.1])
                .unwrap()
        ),
        operation!(nothing, {
            let (emails, names): (Vec<&str>, Vec<&str>) = new_users
                .iter()
                .map(|(email, name)| (&**email, &**name))
                .unzip();
            create_many
                .0
                .write(&create_many.1[0], &[&emails, &names])
                .unwrap()
        }),
    ]
}

// @implements BENCH-2
struct Written {
    key: Vec<String>,
    values: Vec<Vec<i64>>,
}

/// On MySQL.
// @implements BENCH-2
pub fn nested_create(answers: &Value, port: u16) -> Operation {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let options = sqlx::mysql::MySqlConnectOptions::new()
        .host("127.0.0.1")
        .port(port)
        .username("bench");
    let mut client = runtime
        .block_on(MySqlConnection::connect_with(&options))
        .unwrap();
    let input = &answers["ops"]["nestedCreate"]["input"];
    let ((email, name), title) = (user(input), text(&input["title"]));
    let sql = texts(answers, "nestedCreate");
    operation!(keys, {
        let created = async {
            // Dropped before the commit, it rolls back.
            let mut tx = client.begin().await?;
            let insert_user = sqlx::query(sql[0]).bind(&email).bind(&name);
            let id = insert_user.execute(&mut *tx).await?.last_insert_id() as i64;
            let insert_post = sqlx::query(sql[1]).bind(id).bind(&title);
            insert_post.execute(&mut *tx).await?;
            tx.commit().await?;
            Ok::<_, sqlx::Error>(Written {
                key: vec!["id".to_string()],
                values: vec![vec![id]],
            })
        };
        runtime.block_on(created).unwrap()
    })
}
