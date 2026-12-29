//! The generated findOne, findById and createMany run the method hooks of their kind, and a condition added to a
//! createMany fails it, with nothing written. Runs the generated conformance module on in-memory SQLite.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use litedbmodel_runtime::{
    for_driver, raw_execute, register_method_hook, with_ambient_context, with_ambient_transaction,
    with_middleware_scope, Dyn, MethodCall, MethodHook, MethodKind, MethodNext, SqlFailure,
    SqliteDriver, Value,
};

#[path = "../../livedb_runner/src/gen/sqlite.rs"]
#[allow(non_camel_case_types, clippy::all)] // generated; linted as in livedb_runner (main.rs)
#[rustfmt::skip]
mod behaviors;

/// What the hooks saw, and whether they add a condition.
#[derive(Clone, Default)]
struct Hook {
    ran: Arc<Mutex<Vec<String>>>,
    adding: Arc<AtomicBool>,
}

impl MethodHook<usize> for Hook {
    fn wrap(
        &self,
        _model: &Dyn,
        next: &MethodNext<usize>,
        args: &[Dyn],
    ) -> Result<usize, SqlFailure> {
        let call = args[0].downcast_ref::<MethodCall>().expect("the call");
        let operation = format!("{}.{:?}", call.model(), call.kind());
        self.ran.lock().unwrap().push(operation);
        if self.adding.load(Ordering::SeqCst) {
            call.where_("id = ?", vec![Value::Int(1)]);
        }
        next(args)
    }
}

fn tag(id: i64) -> behaviors::TagRow {
    behaviors::TagRow {
        id,
        label: None,
        post_id: 3,
    }
}

// @verifies GEN-13
#[test]
fn the_generated_find_one_find_by_id_and_create_many_run_the_hooks_of_their_kind() {
    let driver = SqliteDriver::in_memory(
        &[
            "CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)",
            "INSERT INTO conf_posts VALUES (3, 7, 'first', NULL, '2026-02-01')",
            "CREATE TABLE conf_tags (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL, label TEXT)",
        ]
        .map(String::from),
    )
    .expect("open in-memory sqlite");
    let hook = Hook::default();
    with_middleware_scope(|| {
        for kind in [
            MethodKind::Find,
            MethodKind::FindOne,
            MethodKind::FindById,
            MethodKind::Create,
            MethodKind::CreateMany,
        ] {
            register_method_hook::<usize, _>(kind, hook.clone());
        }
        let ctx = for_driver(&driver);
        with_ambient_context(&ctx, || {
            let post = behaviors::newestPostOf(7).unwrap_or_else(|e| panic!("{}", e.message));
            assert_eq!(post.map(|p| p.id), Some(3));
            let posts = behaviors::postsOfIds(vec![3]).unwrap_or_else(|e| panic!("{}", e.message));
            assert_eq!(posts.len(), 1);
            // The transaction commits whatever the createMany wrote, also when it failed.
            let create = |id| {
                with_ambient_transaction(&ctx, || Ok(behaviors::createTags(vec![tag(id)])))
                    .unwrap_or_else(|e| panic!("{}", e.message))
            };
            create(1).unwrap_or_else(|e| panic!("{}", e.message));
            assert_eq!(
                *hook.ran.lock().unwrap(),
                [
                    "ConfPost.FindOne",
                    "ConfPost.FindById",
                    "ConfTag.CreateMany"
                ]
            );
            hook.adding.store(true, Ordering::SeqCst);
            let failure = create(2).expect_err("a createMany has no WHERE");
            assert!(
                failure.message.contains("ConfTag.createMany")
                    && failure.message.contains("has no WHERE"),
                "{}",
                failure.message
            );
            let tags = raw_execute(&ctx, "SELECT id FROM conf_tags", &[], false).unwrap();
            assert_eq!(tags.rows.len(), 1);
        });
    });
}
