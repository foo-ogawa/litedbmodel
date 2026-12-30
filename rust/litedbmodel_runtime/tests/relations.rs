//! The relations read when they are used (`related`), by rows written by hand as the generated ones are.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::time::Duration;

use litedbmodel_runtime::generated::{
    _Pair, joined, loaded_many, query, related, run_in_transaction, run_sql, tuples, BehaviorError,
    Field, Param, Reader, RowGroup, RowKeys, WithRelations,
};
use litedbmodel_runtime::{
    create_middleware, for_driver, use_middleware, with_ambient_context, with_middleware_scope,
    SqlHookFn, SqlNext, SqliteDriver, Value,
};

const fn field(name: &'static str, kind: &'static str) -> Field {
    Field {
        name,
        kind,
        nullable: true,
        optional: false,
        children: &[],
    }
}

const USERS: &[Field] = &[field("id", "int"), field("name", "string")];
const POSTS: &[Field] = &[
    field("id", "int"),
    field("user_id", "int"),
    field("title", "string"),
];
const COMMENTS: &[Field] = &[field("id", "int"), field("post_id", "int")];

#[derive(Clone, Default, Debug, PartialEq)]
struct User {
    id: i64,
    name: String,
    _group: RowGroup,
}

#[derive(Clone, Default, Debug, PartialEq)]
struct Post {
    id: i64,
    user_id: Option<i64>,
    title: String,
    _group: RowGroup,
}

struct Comment {
    post_id: Option<i64>,
}

impl WithRelations for User {
    fn _row_group(&mut self) -> &mut RowGroup {
        &mut self._group
    }
    fn _relation_keys(&self, keys: &mut RowKeys) {
        keys.int(0, Some(self.id));
    }
}

impl WithRelations for Post {
    fn _row_group(&mut self) -> &mut RowGroup {
        &mut self._group
    }
    fn _relation_keys(&self, keys: &mut RowKeys) {
        keys.int(0, Some(self.id));
        keys.int(1, self.user_id);
        keys.text(2, Some(&self.title));
    }
}

impl User {
    fn posts(&self) -> Result<&[Post], BehaviorError> {
        related(
            &self._group,
            "posts",
            "id",
            Some(&self.id),
            posts_of,
            |p: &Post| p.user_id,
        )
    }
}

impl Post {
    fn comments(&self) -> Result<&[Comment], BehaviorError> {
        related(
            &self._group,
            "comments",
            "id",
            Some(&self.id),
            comments_of,
            |c: &Comment| c.post_id,
        )
    }
}

fn users() -> Result<Vec<User>, BehaviorError> {
    users_of(3)
}

fn users_of(count: i64) -> Result<Vec<User>, BehaviorError> {
    let read = |r: &Reader<'_>| {
        Ok(User {
            id: r.int(0).unwrap(),
            name: r.text(1).unwrap(),
            ..User::default()
        })
    };
    let sql = "SELECT id, name FROM rel_users ORDER BY id LIMIT ?";
    let params = vec![Param::from(count)];
    joined(query(sql, params, "", "", 0, 0, None, USERS, read)?, "id")
}

fn posts_of(keys: Vec<i64>) -> Result<Vec<Post>, BehaviorError> {
    let sql = "SELECT id, user_id, title FROM rel_posts WHERE user_id IN (SELECT value FROM json_each(?)) ORDER BY id";
    posts_where(sql, vec![Param::from(keys)])
}

fn posts_where(sql: &'static str, params: Vec<Param>) -> Result<Vec<Post>, BehaviorError> {
    let read = |r: &Reader<'_>| {
        Ok(Post {
            id: r.int(0).unwrap(),
            user_id: r.int(1).ok(),
            title: r.text(2).unwrap(),
            ..Post::default()
        })
    };
    let keys = "id,user_id,title";
    joined(query(sql, params, "", "", 0, 0, None, POSTS, read)?, keys)
}

fn comments_of(keys: Vec<i64>) -> Result<Vec<Comment>, BehaviorError> {
    let read = |r: &Reader<'_>| {
        Ok(Comment {
            post_id: r.int(1).ok(),
        })
    };
    let sql = "SELECT id, post_id FROM rel_comments WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY id";
    let keys = vec![Param::from(keys)];
    query(sql, keys, "", "", 0, 0, None, COMMENTS, read)
}

/// Run `body` with users 1, 2 and 3, of whom 3 has no post. It is given what counts the statements since it last did.
fn on<R>(body: impl FnOnce(&dyn Fn() -> Vec<String>) -> R) -> R {
    let driver = SqliteDriver::in_memory(&[
        "CREATE TABLE rel_users (id INTEGER PRIMARY KEY, name TEXT)",
        "CREATE TABLE rel_posts (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT)",
        "CREATE TABLE rel_comments (id INTEGER PRIMARY KEY, post_id INTEGER)",
        "INSERT INTO rel_users VALUES (1, 'a'), (2, 'b'), (3, 'c')",
        "INSERT INTO rel_posts VALUES (10, 1, 'x'), (11, 1, 'y'), (12, 2, 'z'), (13, NULL, 'n')",
        "INSERT INTO rel_comments VALUES (100, 10), (101, 12), (102, 12)",
    ]
    .map(String::from))
    .unwrap();
    let log = Arc::new(Mutex::new(Vec::new()));
    let to = log.clone();
    let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
        to.lock().unwrap().push(sql.to_owned());
        next(sql, params)
    });
    with_middleware_scope(|| {
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        with_ambient_context(&for_driver(&driver), || {
            body(&|| std::mem::take(&mut *log.lock().unwrap()))
        })
    })
}

fn titles(posts: &[Post]) -> Vec<&str> {
    posts.iter().map(|p| p.title.as_str()).collect()
}

// @verifies FR-030-02, FR-030-03, FR-001-02, FR-004-03, FR-030-04, REL-8-01
#[test]
fn a_relation_is_read_when_it_is_used_for_all_the_rows_read_together_sqlite() {
    on(|sent| {
        let mut rows = users().unwrap();
        assert_eq!(sent().len(), 1, "a relation not used is not read");
        rows.reverse(); // the rows are the application's
        let got: Vec<_> = rows.iter().map(|u| titles(u.posts().unwrap())).collect();
        assert_eq!(got, [vec![], vec!["z"], vec!["x", "y"]]);
        assert_eq!(sent().len(), 1);
        let mut counts = Vec::new();
        for user in &rows {
            for post in user.posts().unwrap() {
                counts.push((post.id, post.comments().unwrap().len()));
            }
        }
        assert_eq!(counts, [(12, 2), (10, 1), (11, 0)]);
        let statements = sent();
        assert!(statements.len() == 1 && statements[0].contains("rel_comments"));
        let kept = rows[1].posts().unwrap();
        rows[0]._group.clear_relations();
        assert_eq!(titles(rows[1].posts().unwrap()), ["z"]);
        assert_eq!(sent().len(), 1);
        assert_eq!(titles(kept), ["z"], "what a row lent stays");
    });
}

// @verifies REL-8, REL-5
#[test]
fn a_row_the_application_made_reads_for_itself_and_no_key_sends_nothing() {
    on(|sent| {
        let user = User {
            id: 2,
            ..User::default()
        };
        assert_eq!(titles(user.posts().unwrap()), ["z"]);
        assert_eq!(titles(user.posts().unwrap()), ["z"]);
        assert_eq!(sent().len(), 1);
        let none = related(&user._group, "none", "id", None::<&i64>, posts_of, |p| {
            p.user_id
        });
        assert!(none.unwrap().is_empty() && sent().is_empty());
    });
}

// @verifies REL-8
#[test]
fn what_the_rows_share_is_no_part_of_their_value() {
    on(|sent| {
        let rows = users().unwrap();
        let made = User {
            id: 1,
            name: "a".into(),
            ..User::default()
        };
        assert_eq!(rows[0], made);
        rows[0].posts().unwrap();
        sent();
        assert_eq!(titles(rows[0].clone().posts().unwrap()), ["x", "y"]);
        assert!(sent().is_empty(), "a copy has the relations of the row");
    });
}

// @verifies REL-8, FR-004-04
#[test]
fn a_relation_a_method_read_sends_nothing_and_a_failure_is_not_kept_sqlite() {
    on(|sent| {
        let rows = users().unwrap();
        let posts = posts_of(vec![1, 2, 3]).unwrap();
        let keys: Vec<Option<i64>> = posts.iter().map(|p| p.user_id).collect();
        let rows = loaded_many(rows, "posts", posts, keys).unwrap();
        sent();
        assert_eq!(titles(rows[1].posts().unwrap()), ["z"]);
        assert!(sent().is_empty());
        let fails = |_: Vec<i64>| Err::<Vec<Post>, _>(BehaviorError::new("NO", "no"));
        let of = |p: &Post| p.user_id;
        let failed = related(&rows[0]._group, "other", "id", Some(&1), fails, of);
        assert_eq!(failed.unwrap_err().message, "no");
        let read = related(&rows[0]._group, "other", "id", Some(&1), posts_of, of);
        assert_eq!(titles(read.unwrap()), ["x", "y"]);
    });
}

/// A key a driver gives as a float is that of the integer it is, to the last one a float holds, and of no other one.
// @verifies REL-1
#[test]
fn a_whole_float_is_the_integer_and_only_in_its_range() {
    const EDGE: i64 = -(1 << 53);
    let users = [1, EDGE, i64::MAX, 4].map(|id| User {
        id,
        ..User::default()
    });
    let post = |title: &str| Post {
        title: title.into(),
        ..Post::default()
    };
    // i64::MAX as a float is 2^63, which no i64 is.
    let keys = vec![Some(1.0), Some(EDGE as f64), Some(i64::MAX as f64)];
    let posts = vec![post("1"), post("-2^53"), post("2^63")];
    let rows = loaded_many(joined(users.into(), "id").unwrap(), "posts", posts, keys).unwrap();
    let got: Vec<_> = rows.iter().map(|u| titles(u.posts().unwrap())).collect();
    assert_eq!(got, [vec!["1"], vec!["-2^53"], vec![], vec![]]);
}

// @verifies FR-004-01, REL-6-01, REL-6
#[test]
fn a_relation_used_at_the_same_time_is_read_once_sqlite() {
    let rows = on(|_| users().unwrap());
    let (reads, start) = (AtomicUsize::new(0), Barrier::new(8));
    std::thread::scope(|s| {
        for n in 0..8 {
            let (row, reads, start) = (&rows[n % 3], &reads, &start);
            s.spawn(move || {
                start.wait();
                let read = |keys: Vec<i64>| {
                    reads.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(50));
                    assert_eq!(keys, [1, 2, 3]);
                    Ok(vec![Post {
                        user_id: Some(2),
                        ..Post::default()
                    }])
                };
                let of = |p: &Post| p.user_id;
                let got = related(&row._group, "posts", "id", Some(&row.id), read, of);
                assert_eq!(got.unwrap().len(), usize::from(row.id == 2));
            });
        }
    });
    assert_eq!(reads.load(Ordering::SeqCst), 1);
}

// @verifies REL-8, REL-5
#[test]
fn a_relation_of_two_columns() {
    let key = |p: &Post| {
        let b = p.title.clone();
        p.user_id.map(|a| _Pair { a, b })
    };
    let read = |keys: Vec<_Pair<i64, String>>| {
        let sql = "SELECT id, user_id, title FROM rel_posts WHERE (user_id, title) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) ORDER BY id";
        posts_where(sql, vec![Param::from(tuples(keys)?)])
    };
    on(|sent| {
        let sql = "SELECT id, user_id, title FROM rel_posts ORDER BY id";
        let posts = posts_where(sql, vec![]).unwrap();
        sent();
        let same = |p: &Post| {
            let found = related(
                &p._group,
                "same",
                "user_id,title",
                key(p).as_ref(),
                read,
                key,
            );
            found
                .unwrap()
                .iter()
                .map(|c| c.title.clone())
                .collect::<Vec<_>>()
        };
        let got: Vec<_> = posts.iter().map(same).collect();
        assert_eq!(got, [vec!["x"], vec!["y"], vec!["z"], vec![]]);
        assert_eq!(sent().len(), 1);
    });
}

/// What was read stays, as the rows do, until `clear_relations`.
// @verifies REL-7
#[test]
fn a_relation_read_in_a_transaction_stays_after_its_rollback() {
    on(|sent| {
        let users = users().unwrap();
        let body = || {
            run_sql("INSERT INTO rel_posts VALUES (14, 3, 'w')", vec![], None)?;
            assert_eq!(titles(users[2].posts()?), ["w"]);
            Err::<(), _>(BehaviorError::new("UNDO", "undo"))
        };
        let undone = run_in_transaction(body, None, None);
        assert!(undone.and_then(|r| r).is_err());
        sent();
        assert_eq!(titles(users[2].posts().unwrap()), ["w"]);
        assert!(sent().is_empty());
        users[2]._group.clear_relations();
        assert!(users[2].posts().unwrap().is_empty());
        assert_eq!(sent().len(), 1);
    });
}

// @verifies REL-8
#[test]
fn a_relation_used_outside_the_scope_fails_and_is_read_inside() {
    let rows = on(|_| users().unwrap());
    assert!(rows[0].posts().is_err());
    on(|_| assert_eq!(titles(rows[0].posts().unwrap()), ["x", "y"]));
}

// @verifies FR-030-05, REL-8
#[test]
fn a_row_whose_key_was_changed_has_the_children_of_its_key_sqlite() {
    let of = |user: &mut User, id: i64| -> Vec<String> {
        user.id = id;
        let posts = user.posts().unwrap();
        posts.iter().map(|p| p.title.clone()).collect()
    };
    on(|sent| {
        for (count, used) in [(1, false), (1, true), (3, false), (3, true)] {
            let mut rows = users_of(count).unwrap();
            let user = &mut rows[0];
            if used {
                assert_eq!(of(user, 1), ["x", "y"]);
            }
            assert_eq!(of(user, 2), ["z"]);
            run_sql("INSERT INTO rel_posts VALUES (20, 9, 'nine')", vec![], None).unwrap();
            assert_eq!(of(user, 9), ["nine"]);
            sent();
            assert_eq!(of(user, 9), ["nine"]);
            assert_eq!(of(user, 1), ["x", "y"]);
            assert!(sent().is_empty());
            run_sql("DELETE FROM rel_posts WHERE id = 20", vec![], None).unwrap();
        }
        let mut made = User::default();
        assert_eq!(of(&mut made, 1), ["x", "y"]);
        assert_eq!(of(&mut made, 2), ["z"]);
    });
}
