//! The types of a row that was read: of what it relates to, of its key and of a computed column. The compiler
//! checks them: a field of another type does not build.

macro_rules! ordinary {
    ($check:ident, $module:ident, $path:literal) => {
        #[path = $path]
        // generated; linted as in livedb_runner (main.rs)
        #[allow(non_camel_case_types, dead_code, clippy::all)]
        mod $module;

        fn $check() {
            use litedbmodel_runtime::generated::BehaviorError;
            use $module::*;
            let _: fn(&ConfPost) -> i64 = |row| row.id;
            let _: fn(&ConfPost) -> Result<Option<&ConfUser>, BehaviorError> = ConfPost::author;
            let _: fn(&ConfPost) -> Result<&[ConfTag], BehaviorError> = ConfPost::tags;
            let _: fn(ConfPostPkeyResult) -> Vec<Vec<i64>> = |keys| keys.values;
            let _: fn(ConfAuthorReport) -> (i64, String) = |row| (row.total, row.author);
            let _: fn(ConfMessageBounds) -> Option<i64> = |row| row.first_at;
        }
    };
}

ordinary!(
    ordinary_sqlite,
    sqlite,
    "../../livedb_runner/src/gen/sqlite.rs"
);
ordinary!(
    ordinary_postgres,
    postgres,
    "../../livedb_runner/src/gen/postgres.rs"
);
ordinary!(
    ordinary_mysql,
    mysql,
    "../../livedb_runner/src/gen/mysql.rs"
);

// @verifies FR-010-02
#[test]
fn a_relation_a_key_and_a_computed_column_have_an_ordinary_type_sqlite() {
    ordinary_sqlite();
}

// @verifies FR-010-02
#[test]
fn a_relation_a_key_and_a_computed_column_have_an_ordinary_type_postgres() {
    ordinary_postgres();
}

// @verifies FR-010-02
#[test]
fn a_relation_a_key_and_a_computed_column_have_an_ordinary_type_mysql() {
    ordinary_mysql();
}
