//! The names an application writes: the crate root's `Middleware` is the seam's hook trait, which it implements
//! with the terminal of `litedbmodel_runtime::exec_context`, the middleware module is reached as
//! `litedbmodel_runtime::middleware`, and a failure carrying an Error Value is built with
//! `BehaviorError::with_detail`. The public names of the crate are the ones the API reference (docs/api/rust)
//! lists, and a user's crate with the generated module of its models compiles against them.

use std::collections::BTreeSet;
use std::path::Path;
use std::process::Command;
use std::sync::Mutex;

use litedbmodel_runtime::exec_context::SeamNext;
use litedbmodel_runtime::middleware::{with_middleware_scope, MethodKind};
use litedbmodel_runtime::{
    for_driver, with_ambient_context, BehaviorError, DBConfig, DBConfigOptions, DBModel, Driver,
    ErrorDetail, Middleware, RunInfo, SqlFailure, SqliteDriver, TransactionOptions, Value,
};

/// The module generated from a user's models.
#[path = "gen/select_star.rs"]
mod models;

/// A hook of the seam an application writes: it sees each statement and passes it on.
// @implements MW-4
struct Seen(Mutex<Vec<String>>);

// @implements MW-4
impl Middleware<RunInfo> for Seen {
    // @implements MW-4
    fn wrap(
        &self,
        sql: &str,
        params: &[Value],
        next: &SeamNext<RunInfo>,
    ) -> Result<RunInfo, SqlFailure> {
        self.0.lock().unwrap().push(sql.to_string());
        next(sql, params)
    }
}

// @verifies CRUD-4-1
#[test]
fn the_names_an_application_writes() {
    let seen = Seen(Mutex::new(Vec::new()));
    let hooks: Vec<Box<dyn Middleware<RunInfo>>> = vec![Box::new(seen)];
    let terminal = |_: &str, _: &[Value]| -> Result<RunInfo, SqlFailure> {
        Ok(RunInfo {
            changes: 1,
            last_insert_rowid: 0,
        })
    };
    let ran = hooks[0].wrap("UPDATE t SET a = 1", &[], &terminal).unwrap();
    assert_eq!(ran.changes, 1);

    assert_eq!(with_middleware_scope(|| MethodKind::Find), MethodKind::Find);
    let detail = ErrorDetail {
        field: Some("id".into()),
        ..ErrorDetail::default()
    };
    let e = BehaviorError::with_detail("TYPE_MISMATCH", "id: not an int", detail.clone());
    assert_eq!(
        (e.code(), e.message.as_str()),
        ("TYPE_MISMATCH", "id: not an int")
    );
    assert_eq!(e.detail.as_deref(), Some(&detail));
}

/// The names the API reference lists: the pages its index links, and what the index writes in full.
// @implements API-1
fn documented_names() -> BTreeSet<String> {
    let index = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/api/rust/README.md"),
    )
    .expect("the index of the API reference");
    let mut names = BTreeSet::new();
    let mut in_full = false;
    for line in index.lines() {
        if let Some(section) = line.strip_prefix("## ") {
            in_full = matches!(section, "Enumerations" | "Type Aliases" | "Variables");
        }
        if let Some(name) = line.strip_prefix("### ").filter(|_| in_full) {
            // The index escapes `_` in a heading (`LIMIT\_CONTEXT\_FIND`).
            names.insert(name.replace("\\_", "_"));
        }
        for kind in ["](classes/", "](interfaces/", "](functions/"] {
            for link in line.split(kind).skip(1) {
                let page = link.split(".md)").next().expect("a page of the index");
                names.insert(page.rsplit('.').next().expect("a name").to_string());
            }
        }
    }
    names
}

/// The names another crate can write, as rustdoc lists every public item of the crate (`all.html`; a hidden
/// module is not part of it), with the features the API reference is written with.
// @implements API-1
fn public_names() -> BTreeSet<String> {
    let target = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .parent()
        .expect("the target directory");
    let documented = Command::new(env!("CARGO"))
        .args(["doc", "--quiet", "--no-deps", "--lib", "--features"])
        .args(["livedb,web", "--target-dir"])
        .arg(target)
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .status()
        .expect("run cargo doc");
    assert!(documented.success(), "cargo doc failed");
    let all = std::fs::read_to_string(target.join("doc/litedbmodel_runtime/all.html"))
        .expect("the list of all items");
    // A link to a `#section` is the page's own table of contents.
    all.split("<li><a href=\"")
        .skip(1)
        .filter(|item| !item.starts_with('#'))
        .map(|item| {
            let (_, text) = item.split_once("\">").expect("the text of a link");
            let path = text.split("</a>").next().expect("the path of an item");
            path.rsplit("::").next().expect("a name").to_string()
        })
        .collect()
}

// @verifies API-1-01
#[test]
fn the_exports_are_the_names_the_api_reference_lists() {
    let (public, listed) = (public_names(), documented_names());
    assert!(listed.contains("DBModel"), "{listed:?}");
    let unlisted: Vec<_> = public.difference(&listed).collect();
    let missing: Vec<_> = listed.difference(&public).collect();
    assert!(
        unlisted.is_empty() && missing.is_empty(),
        "public and not listed: {unlisted:?}; listed and not public: {missing:?}"
    );
}

/// An application's own items typed by the public names, over the generated module of its models.
// @implements API-1
pub fn accounts(driver: &dyn Driver) -> Result<Vec<models::Account>, BehaviorError> {
    with_ambient_context(&for_driver(driver), models::reversed)
}

/// Compiled, not run: it configures a database of a server.
// @implements API-1
#[allow(dead_code)]
pub fn configure(config: DBConfig, options: DBConfigOptions) -> Result<(), SqlFailure> {
    DBModel::set_config(config, options)
}

/// Compiled, not run: it needs the configured database.
// @implements API-1
#[allow(dead_code)]
pub fn accounts_in_a_transaction(
    options: TransactionOptions,
) -> Result<Vec<models::Account>, BehaviorError> {
    DBModel::transaction(models::reversed, options)
}

// A user's module outside the crate: this test target holds the generated module of its models and the items
// above, typed by the public names, and compiles against the crate as a dependency.
// @verifies API-1-02
#[test]
fn a_model_of_the_user_compiles_against_the_crate() {
    let driver = SqliteDriver::in_memory(
        &[
            "CREATE TABLE accounts_reversed (name TEXT, email TEXT, id INTEGER)",
            "INSERT INTO accounts_reversed VALUES ('Ann', 'ann@example.com', 1)",
        ]
        .map(String::from),
    )
    .expect("open in-memory sqlite");
    let rows = accounts(&driver).unwrap_or_else(|e| panic!("{}", e.message));
    let names: Vec<_> = rows.iter().map(|r| r.name.as_deref()).collect();
    assert_eq!(names, [Some("Ann")]);
}
