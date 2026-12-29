//! What the large-volume tests of SQLite and of the database servers share: the rows (`test/fixtures/large-volume.sql`), and what
//! is read of them and written.

use litedbmodel_runtime::BehaviorError;

pub const LIST: i64 = 20_000;

pub fn schema() -> Vec<String> {
    include_str!("../../../../test/fixtures/large-volume.sql")
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with("--"))
        .map(str::to_string)
        .collect()
}

pub fn ok<T>(result: Result<T, BehaviorError>) -> T {
    result.unwrap_or_else(|e| panic!("{}", e.message))
}

/// The first post of an author, and how many it has.
pub fn posts_of(author: i64) -> (i64, i64) {
    match author {
        1 => (1, 50_000),
        2 => (50_001, 999),
        3 => (51_000, 1_000),
        4 => (52_000, 1_001),
        5..=LIST => (52_996 + author, 1),
        _ => (0, 0),
    }
}

/// The same for the generated module of each database.
#[macro_export]
macro_rules! check_large_volume {
    ($entries:ident, $driver:expr, $users:expr) => {{
        use litedbmodel_runtime::{with_ambient_context, with_ambient_transaction, Driver};
        use $crate::common::large_volume::{ok, posts_of, LIST};
        let driver: &dyn Driver = $driver;
        let ctx = litedbmodel_runtime::for_driver(driver);
        for author in [LIST + 1, 5, 2, 3, 4, 1] {
            let ids: Vec<i64> = ok(with_ambient_context(&ctx, || $entries::posts(author)))
                .iter()
                .map(|p| p.id)
                .collect();
            let (first, n) = posts_of(author);
            assert!(
                ids.iter().copied().eq(first..first + n),
                "the posts of {author}: {} rows, not {n}",
                ids.len()
            );
        }

        let named: Vec<i64> = (40_001..=40_000 + LIST).collect();
        let found = ok(with_ambient_context(&ctx, || {
            $entries::postsByIds(named.clone())
        }));
        assert!(found.iter().map(|p| p.id).eq(named));

        let users = ok(with_ambient_context(&ctx, $users));
        assert!(users.iter().map(|u| u.id).eq(1..=LIST));
        for user in &users {
            let (first, n) = posts_of(user.id);
            let posts = ok(with_ambient_context(&ctx, || user.posts()));
            assert!(
                posts.iter().map(|p| p.id).eq(first..first + n),
                "user {} has {} posts, not {n}",
                user.id,
                posts.len()
            );
        }

        let keys = ok(with_ambient_transaction(&ctx, || {
            $entries::createTags(
                (1..=LIST)
                    .map(|id| $entries::TagRow {
                        id,
                        post_id: id,
                        label: Some(format!("tag {id}")),
                    })
                    .collect(),
            )?;
            $entries::relabelTagsReturning(
                (1..=LIST)
                    .map(|id| $entries::TagLabel {
                        id,
                        label: format!("new {id}"),
                    })
                    .collect(),
            )
        }));
        let mut written: Vec<i64> = keys.values.iter().map(|key| key[0]).collect();
        written.sort_unstable();
        assert!(written.into_iter().eq(1..=LIST));
    }};
}
