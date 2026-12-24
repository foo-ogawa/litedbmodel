// litedbmodel SCP LIVE-DB conformance — the Rust leg (#36 WS7g; leaf/emitter cutover #141, #163).
//
// What runs here is the module bc GENERATED for this language from the SAME declaration the TS leg
// runs (conformance/harness.ts → emitBehaviorModule → `bc generate --lang rust-typed-native`, one
// module per live dialect in `src/gen/<dialect>.rs`, written by conformance/gen-livedb.ts). Nothing
// is replayed from a serialized bundle: a leaf-executed module needs a LIVE in-process handle, which
// is why the recorder-era bundle-replay model is gone.
//
// The ONLY hand-wiring is what makes the generated modules callable as a HARNESS (CLAUDE.md §3.1): each entry
// is invoked by its SIGNATURE, with the context that `with_ambient_context` or `transaction` sets; the `DISPATCH`
// table is the sanctioned signature-direct call table on `vector.entry`, not a per-endpoint exec seam.
//
// Every vector is compared against what the TS leg observed on the SAME server for the SAME dialect
// (conformance/vectors-livedb/livedb.json): the ORDERED statements that went to the database (seen by a
// middleware), the
// FULL nested typed result (relation children and their field VALUES included — a row count is not a
// check, #150), and the resulting DB state for a write.
//
// REAL DBs, no mock, NO silent skip: if PG or MySQL is unreachable this ERRORS OUT LOUDLY (exit 3).
// Emits the machine-readable JSON summary the orchestrator expects as its LAST stdout line:
//
//   {"lang":"rust-livedb","suites":{"livedb-pg":{..},"livedb-mysql":{..}},"total_pass",...}
//
// Exit: 0 all pass, 1 any fail, 2 corpus-version mismatch / usage, 3 DB unreachable.

// The live-DB drivers (PostgresDriver / MysqlDriver) are behind the runtime's `livedb` feature, so the
// runner is only meaningful with `--features livedb` (the LEGS invocation always passes it, and the
// SQLite conformance bar keeps the runner out of the default build). Without it, fail LOUDLY.
#[cfg(not(feature = "livedb"))]
fn main() {
    eprintln!("FATAL: livedb_runner must be built with --features livedb");
    std::process::exit(2);
}

// The bc-generated covered modules, one per live dialect (emitter OUTPUT — never hand-edited). The
// nested relation outTypes bc names `Row_child` are non-camel-case TYPES, and the covered de-box is not
// this runner's code to lint, so the generated tree is held OUT of the runner's lint gate here.
#[cfg(feature = "livedb")]
#[allow(
    non_camel_case_types,
    non_snake_case,
    dead_code,
    clippy::all,
    clippy::pedantic
)]
mod gen {
    pub mod mysql;
    pub mod postgres;
}

#[cfg(feature = "livedb")]
fn main() {
    std::process::exit(imp::run());
}

#[cfg(feature = "livedb")]
mod imp {
    use std::sync::{Arc, Mutex};

    use litedbmodel_runtime::{
        create_middleware, for_driver, raw_execute, raw_query, transaction, use_middleware,
        with_ambient_context, with_middleware_scope, BehaviorError, BoxFuture, ExecutionContext,
        MysqlDriver, Next, PostgresDriver, SeamResult, SqlFailure, SqlHook, TransactionOptions,
        TxDialect, Value, WireValue,
    };
    use serde_json::{Map, Number, Value as J};

    use crate::gen::{mysql as my, postgres as pg};

    /// The corpus schema version this leg supports (harness CORPUS_VERSION — fail-closed on a mismatch,
    /// exactly as the python/php/go legs do).
    const SUPPORTED_CORPUS_VERSION: i64 = 5;

    // ── canonical comparison ────────────────────────────────────────────────────────────────────────
    //
    // Two NUMERIC REPRESENTATIONS of one declared type are folded, and nothing else — a differing VALUE
    // still compares unequal (the SAME rule as the python `_canon` / php `canonical` / go `canon`):
    //   - {"$bigint":"N"} (how the TS reference encodes a bc `int` cell for JSON) folds to the integer N;
    //   - an INTEGRAL float (a JS `number` for an int32 column, or a driver-scanned INTEGER cell) folds
    //     to the integer it denotes. 10.5 still differs from 10.
    // Object keys are SORTED so key ORDER never enters the comparison (the generated structs are alpha-
    // ordered; the corpus rows are DB-column-ordered — canon removes the difference), the SAME way the
    // go/py/php canon do.

    fn canon(v: &J) -> String {
        match v {
            J::Null => "null".to_string(),
            J::Bool(b) => {
                if *b {
                    "true".to_string()
                } else {
                    "false".to_string()
                }
            }
            J::String(s) => format!("{s:?}"),
            J::Number(n) => canon_number(n),
            J::Array(a) => {
                let parts: Vec<String> = a.iter().map(canon).collect();
                format!("[{}]", parts.join(","))
            }
            J::Object(m) => {
                // The bigint tag folds to its integer (the ONLY single-key object that is not a real record).
                if m.len() == 1 {
                    if let Some(J::String(s)) = m.get("$bigint") {
                        return s.clone();
                    }
                }
                let mut keys: Vec<&String> = m.keys().collect();
                keys.sort();
                let parts: Vec<String> = keys
                    .into_iter()
                    .map(|k| format!("{k:?}:{}", canon(&m[k])))
                    .collect();
                format!("{{{}}}", parts.join(","))
            }
        }
    }

    /// Fold a JSON number to canon text: an integer prints plain; an INTEGRAL float prints as the
    /// integer it denotes; a fractional float prints its shortest round-trip form.
    fn canon_number(n: &Number) -> String {
        if let Some(i) = n.as_i64() {
            return i.to_string();
        }
        if let Some(u) = n.as_u64() {
            return u.to_string();
        }
        if let Some(f) = n.as_f64() {
            if f.is_finite() && f == f.trunc() {
                return (f as i64).to_string();
            }
            return format!("{f}");
        }
        n.to_string()
    }

    fn num_f64(f: f64) -> J {
        Number::from_f64(f).map(J::Number).unwrap_or(J::Null)
    }

    // ── result lowering: a bc-generated typed struct → the plain JSON tree canon compares ─────────────
    //
    // Rust has no reflection, so — unlike the go leg's `reflectToAny` — the harness lowers each generated
    // outType with an explicit `ToCompare` impl. A struct's field name IS its wire key (bc lowercases the
    // wire key's first letter to make the field exported; here the field name already matches), so the
    // macro maps `self.<field>` under `"<field>"`; canon sorts the keys, so field ORDER is irrelevant.
    // This is HARNESS glue (the rust twin of go's reflect lowering), not business logic — no SQL, no
    // dialect branch, no result reshaping.

    trait ToCompare {
        fn to_compare(&self) -> J;
    }

    impl ToCompare for f64 {
        fn to_compare(&self) -> J {
            num_f64(*self)
        }
    }
    impl ToCompare for i64 {
        fn to_compare(&self) -> J {
            J::Number(Number::from(*self))
        }
    }
    impl ToCompare for String {
        fn to_compare(&self) -> J {
            J::String(self.clone())
        }
    }
    impl<T: ToCompare> ToCompare for Option<T> {
        fn to_compare(&self) -> J {
            match self {
                Some(v) => v.to_compare(),
                None => J::Null,
            }
        }
    }
    impl<T: ToCompare> ToCompare for Vec<T> {
        fn to_compare(&self) -> J {
            J::Array(self.iter().map(ToCompare::to_compare).collect())
        }
    }

    /// The authored name of a field: its own, or the one written where Rust spells it in snake_case.
    macro_rules! authored {
        ($f:ident) => {
            stringify!($f)
        };
        ($f:ident $name:literal) => {
            $name
        };
    }
    macro_rules! impl_to_compare {
        ($($m:ident)::+ { $($f:ident $(=> $name:literal)?),+ $(,)? }) => {
            impl ToCompare for $($m)::+ {
                fn to_compare(&self) -> J {
                    let mut o = Map::new();
                    $( o.insert(authored!($f $($name)?).to_string(), self.$f.to_compare()); )+
                    J::Object(o)
                }
            }
        };
    }

    // The outType of every entry `callEntry` dispatches — for BOTH dialect modules (same declaration,
    // so the same fields). Only the endpoints the live-DB corpus actually carries are here (the
    // config-gated capped/uncapped/top relation reads are excluded by gen-livedb.ts, so their structs
    // are not lowered).
    impl_to_compare!(pg::PostsRow {
        author_id,
        created_at,
        id,
        status,
        title
    });
    impl_to_compare!(my::PostsRow {
        author_id,
        created_at,
        id,
        status,
        title
    });
    impl_to_compare!(pg::PostsTopRow {
        author_id,
        created_at,
        id,
        status,
        title
    });
    impl_to_compare!(my::PostsTopRow {
        author_id,
        created_at,
        id,
        status,
        title
    });
    impl_to_compare!(pg::RacksWithBinsRow {
        site_id,
        rack_no,
        bins
    });
    impl_to_compare!(my::RacksWithBinsRow {
        site_id,
        rack_no,
        bins
    });
    impl_to_compare!(pg::RacksWithBinsRow_bins {
        site_id,
        bin_no,
        rack_no,
        items
    });
    impl_to_compare!(my::RacksWithBinsRow_bins {
        site_id,
        bin_no,
        rack_no,
        items
    });
    impl_to_compare!(pg::RacksWithBinsRow_bins_items {
        site_id,
        item_no,
        bin_no
    });
    impl_to_compare!(my::RacksWithBinsRow_bins_items {
        site_id,
        item_no,
        bin_no
    });
    impl_to_compare!(pg::PageRow { id, title });
    impl_to_compare!(my::PageRow { id, title });
    impl_to_compare!(pg::PostsByIdsRow { id, title });
    impl_to_compare!(my::PostsByIdsRow { id, title });
    impl_to_compare!(pg::FeedRow {
        author_id,
        id,
        status,
        title
    });
    impl_to_compare!(my::FeedRow {
        author_id,
        id,
        status,
        title
    });
    impl_to_compare!(pg::PagedFeedRow {
        author_id,
        id,
        status,
        title
    });
    impl_to_compare!(my::PagedFeedRow {
        author_id,
        id,
        status,
        title
    });
    impl_to_compare!(pg::OptionalOnlyFeedRow {
        author_id,
        id,
        status
    });
    impl_to_compare!(my::OptionalOnlyFeedRow {
        author_id,
        id,
        status
    });
    impl_to_compare!(pg::QuotedOrderFeedRow {
        author_id,
        id,
        status,
        title
    });
    impl_to_compare!(my::QuotedOrderFeedRow {
        author_id,
        id,
        status,
        title
    });
    impl_to_compare!(pg::QuotedWhereOrderFeedRow { id, status, title });
    impl_to_compare!(my::QuotedWhereOrderFeedRow { id, status, title });
    impl_to_compare!(pg::ViewFeedRow {
        author_id,
        id,
        status,
        title
    });
    impl_to_compare!(my::ViewFeedRow {
        author_id,
        id,
        status,
        title
    });
    impl_to_compare!(pg::UsersWithPostsRow { id, name, posts });
    impl_to_compare!(my::UsersWithPostsRow { id, name, posts });
    impl_to_compare!(pg::UsersWithPostsRow_posts {
        author_id,
        created_at,
        id,
        status,
        tags,
        title
    });
    impl_to_compare!(my::UsersWithPostsRow_posts {
        author_id,
        created_at,
        id,
        status,
        tags,
        title
    });
    impl_to_compare!(pg::UsersWithPostsRow_posts_tags { id, label, post_id });
    impl_to_compare!(my::UsersWithPostsRow_posts_tags { id, label, post_id });
    impl_to_compare!(pg::PostsWithAuthorRow {
        author,
        author_id,
        created_at,
        id,
        status,
        title
    });
    impl_to_compare!(my::PostsWithAuthorRow {
        author,
        author_id,
        created_at,
        id,
        status,
        title
    });
    impl_to_compare!(pg::PostsWithAuthorRow_author {
        id,
        name,
        post_count
    });
    impl_to_compare!(my::PostsWithAuthorRow_author {
        id,
        name,
        post_count
    });
    impl_to_compare!(pg::NotesRow {
        archived,
        author_id,
        body,
        id
    });
    impl_to_compare!(pg::NotesByAuthorRow {
        archived,
        author_id,
        body,
        id
    });
    impl_to_compare!(pg::UsersWithFilteredRelationsRow {
        id,
        latest_note => "latestNote",
        live_posts => "livePosts",
        name,
        notes
    });
    impl_to_compare!(pg::UsersWithFilteredRelationsRow_latestNote {
        archived,
        author_id,
        body,
        id
    });
    impl_to_compare!(pg::UsersWithFilteredRelationsRow_livePosts {
        author_id,
        created_at,
        id,
        status,
        title
    });
    impl_to_compare!(pg::UsersWithFilteredRelationsRow_notes {
        archived,
        author_id,
        body,
        id
    });
    impl_to_compare!(my::NotesRow {
        archived,
        author_id,
        body,
        id
    });
    impl_to_compare!(my::NotesByAuthorRow {
        archived,
        author_id,
        body,
        id
    });
    impl_to_compare!(my::UsersWithFilteredRelationsRow {
        id,
        latest_note => "latestNote",
        live_posts => "livePosts",
        name,
        notes
    });
    impl_to_compare!(my::UsersWithFilteredRelationsRow_latestNote {
        archived,
        author_id,
        body,
        id
    });
    impl_to_compare!(my::UsersWithFilteredRelationsRow_livePosts {
        author_id,
        created_at,
        id,
        status,
        title
    });
    impl_to_compare!(my::UsersWithFilteredRelationsRow_notes {
        archived,
        author_id,
        body,
        id
    });
    impl_to_compare!(litedbmodel_runtime::WriteSummary {
        changes,
        last_insert_rowid => "lastInsertRowid"
    });
    impl_to_compare!(pg::CreatePostReturningRow { id, title });
    impl_to_compare!(my::CreatePostReturningRow { id, title });
    impl_to_compare!(pg::RenamePostReturningRow { id, title });
    impl_to_compare!(my::RenamePostReturningRow { id, title });
    impl_to_compare!(pg::RemovePostReturningRow { id, title });
    impl_to_compare!(my::RemovePostReturningRow { id, title });
    impl_to_compare!(pg::RestatusPostsReturningRow { id, status });
    impl_to_compare!(my::RestatusPostsReturningRow { id, status });
    impl_to_compare!(pg::RemovePostsByAuthorReturningRow { id, title });
    impl_to_compare!(my::RemovePostsByAuthorReturningRow { id, title });
    impl_to_compare!(pg::TypedRowsRow {
        flag,
        id,
        label,
        ts
    });
    impl_to_compare!(my::TypedRowsRow {
        flag,
        id,
        label,
        ts
    });
    impl_to_compare!(pg::CreateDocRow { doc_id, title });
    impl_to_compare!(my::CreateDocRow { doc_id, title });
    impl_to_compare!(pg::CreateLineRow {
        line_no,
        order_id,
        sku
    });
    impl_to_compare!(my::CreateLineRow {
        line_no,
        order_id,
        sku
    });
    impl_to_compare!(pg::CreateTagsReturningRow { id, label });
    impl_to_compare!(my::CreateTagsReturningRow { id, label });
    impl_to_compare!(pg::RelabelTagsReturningRow { id, label });
    impl_to_compare!(my::RelabelTagsReturningRow { id, label });
    impl_to_compare!(pg::RemoveTagsReturningRow { id, label });
    impl_to_compare!(my::RemoveTagsReturningRow { id, label });
    impl_to_compare!(pg::StampsAtRow { id });
    impl_to_compare!(my::StampsAtRow { id });
    impl_to_compare!(pg::StampsInRow { id });
    impl_to_compare!(my::StampsInRow { id });

    // ── input decode (corpus JSON → the entry's positional native args) ───────────────────────────────

    fn in_i64(o: &J, k: &str) -> i64 {
        o.get(k)
            .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
            .unwrap_or(0)
    }
    /// An optional predicate input (Feed's `status` / `since`): absent or JSON null ⇒ None (the SKIP-drop
    /// case) — the same nil the go `optStr` yields.
    fn in_opt_str<'a>(o: &'a J, k: &str) -> Option<&'a str> {
        match o.get(k) {
            None | Some(J::Null) => None,
            Some(v) => v.as_str(),
        }
    }
    /// The INT twin of `in_opt_str` (PagedFeed's `minId` cursor) — the go `optI64`.
    fn in_opt_i64(o: &J, k: &str) -> Option<i64> {
        match o.get(k) {
            None | Some(J::Null) => None,
            Some(v) => v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)),
        }
    }
    fn in_i64s(o: &J, k: &str) -> Vec<i64> {
        o.get(k)
            .and_then(J::as_array)
            .map(|a| {
                a.iter()
                    .map(|e| {
                        e.as_i64()
                            .or_else(|| e.as_f64().map(|f| f as i64))
                            .unwrap_or(0)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
    /// A NULL-able column array (PG's one-array-per-column UNNEST bind): `None` for a JSON null.
    fn in_opt_i64s(o: &J, k: &str) -> Vec<Option<i64>> {
        o.get(k)
            .and_then(J::as_array)
            .map(|a| {
                a.iter()
                    .map(|e| e.as_i64().or_else(|| e.as_f64().map(|f| f as i64)))
                    .collect()
            })
            .unwrap_or_default()
    }
    /// The TEXT twin of `in_opt_i64s`.
    fn in_opt_strs(o: &J, k: &str) -> Vec<Option<String>> {
        o.get(k)
            .and_then(J::as_array)
            .map(|a| a.iter().map(|e| e.as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    }
    fn in_records(o: &J) -> Vec<J> {
        o.get("rows")
            .and_then(J::as_array)
            .cloned()
            .unwrap_or_default()
    }

    // ── the sanctioned conformance switch (CLAUDE.md §3.1): one signature-direct call per endpoint ─────
    //
    // The batch endpoints bind a per-dialect INPUT shape (PG columnar arrays vs MySQL/SQLite one record
    // array — the SAME split the generated signatures declare), so those arms branch on dialect. Every
    // other arm is the same signature-direct call for both dialects.

    /// One endpoint of [`DISPATCH`]: the dialect flag and the vector's input, returning what the
    /// generated method returned. Non-capturing, so each coerces to a plain `fn` pointer.
    type EntryFn = for<'a> fn(bool, &'a J) -> BoxFuture<'a, Result<J, BehaviorError>>;

    /// The conformance runner's endpoint TABLE — the sanctioned harness form (CLAUDE.md §3, the shape
    /// python/php already have with `ops[vector["entry"]]`). Every body is a signature-direct call on
    /// the dialect's generated module (§3.1); the table only decides WHICH one runs.
    ///
    /// A table and not a `match` for one reason: the set of entries this runner can dispatch is then a
    /// VALUE, so [`entry_coverage`] can assert the corpus is covered before a single query runs. A
    /// `match` ends in a catch-all, so a missed endpoint COMPILED and surfaced only as a failing
    /// vector on a live database — and the static scanner that used to look for it was fooled twice by
    /// comment and string syntax it did not model (#201, #222).
    ///
    /// The batch endpoints bind a per-dialect input shape (PG columnar arrays vs MySQL one record
    /// array), so those bodies branch on `pg`. An endpoint that takes no input, or that is spelled the
    /// same for both dialects, names the parameter it does not read with a leading underscore.
    const DISPATCH: &[(&str, EntryFn)] = &[
        ("posts", |pg, input| {
            Box::pin(async move {
                let a = in_i64(input, "authorId");
                if pg {
                    pg::posts(a).await.map(|r| r.to_compare())
                } else {
                    my::posts(a).await.map(|r| r.to_compare())
                }
            })
        }),
        ("postsTop", |pg, _input| {
            Box::pin(async move {
                if pg {
                    pg::posts_top().await.map(|r| r.to_compare())
                } else {
                    my::posts_top().await.map(|r| r.to_compare())
                }
            })
        }),
        ("page", |pg, input| {
            Box::pin(async move {
                let (l, o) = (in_i64(input, "limit"), in_i64(input, "offset"));
                if pg {
                    pg::page(l, o).await.map(|r| r.to_compare())
                } else {
                    my::page(l, o).await.map(|r| r.to_compare())
                }
            })
        }),
        ("postsByIds", |pg, input| {
            Box::pin(async move {
                let ids = in_i64s(input, "ids");
                if pg {
                    pg::posts_by_ids(ids).await.map(|r| r.to_compare())
                } else {
                    my::posts_by_ids(ids).await.map(|r| r.to_compare())
                }
            })
        }),
        ("pagedFeed", |pg, input| {
            Box::pin(async move {
                let (a, m, s, l, o) = (
                    in_i64(input, "authorId"),
                    in_opt_i64(input, "minId"),
                    in_opt_str(input, "status"),
                    in_i64(input, "limit"),
                    in_i64(input, "offset"),
                );
                if pg {
                    pg::paged_feed(a, m, s, l, o).await.map(|r| r.to_compare())
                } else {
                    my::paged_feed(a, m, s, l, o).await.map(|r| r.to_compare())
                }
            })
        }),
        ("feed", |pg, input| {
            Box::pin(async move {
                let (a, s, si) = (
                    in_i64(input, "authorId"),
                    in_opt_str(input, "status"),
                    in_opt_str(input, "since"),
                );
                if pg {
                    pg::feed(a, s, si).await.map(|r| r.to_compare())
                } else {
                    my::feed(a, s, si).await.map(|r| r.to_compare())
                }
            })
        }),
        ("optionalOnlyFeed", |pg, input| {
            Box::pin(async move {
                let (a, s) = (in_opt_i64(input, "authorId"), in_opt_str(input, "status"));
                if pg {
                    pg::optional_only_feed(a, s).await.map(|r| r.to_compare())
                } else {
                    my::optional_only_feed(a, s).await.map(|r| r.to_compare())
                }
            })
        }),
        ("quotedOrderFeed", |pg, input| {
            Box::pin(async move {
                let (a, m, l) = (
                    in_i64(input, "authorId"),
                    in_opt_i64(input, "minId"),
                    in_i64(input, "limit"),
                );
                if pg {
                    pg::quoted_order_feed(a, m, l).await.map(|r| r.to_compare())
                } else {
                    my::quoted_order_feed(a, m, l).await.map(|r| r.to_compare())
                }
            })
        }),
        ("quotedWhereOrderFeed", |pg, input| {
            Box::pin(async move {
                let s = in_opt_str(input, "status");
                if pg {
                    pg::quoted_where_order_feed(s).await.map(|r| r.to_compare())
                } else {
                    my::quoted_where_order_feed(s).await.map(|r| r.to_compare())
                }
            })
        }),
        ("viewFeed", |pg, input| {
            Box::pin(async move {
                let s = in_opt_str(input, "status");
                if pg {
                    pg::view_feed(s).await.map(|r| r.to_compare())
                } else {
                    my::view_feed(s).await.map(|r| r.to_compare())
                }
            })
        }),
        ("usersWithPosts", |pg, _input| {
            Box::pin(async move {
                if pg {
                    pg::users_with_posts().await.map(|r| r.to_compare())
                } else {
                    my::users_with_posts().await.map(|r| r.to_compare())
                }
            })
        }),
        ("racksWithBins", |pg, input| {
            Box::pin(async move {
                let s = in_i64(input, "siteId");
                if pg {
                    pg::racks_with_bins(s).await.map(|r| r.to_compare())
                } else {
                    my::racks_with_bins(s).await.map(|r| r.to_compare())
                }
            })
        }),
        ("postsWithAuthor", |pg, _input| {
            Box::pin(async move {
                if pg {
                    pg::posts_with_author().await.map(|r| r.to_compare())
                } else {
                    my::posts_with_author().await.map(|r| r.to_compare())
                }
            })
        }),
        ("notes", |pg, _input| {
            Box::pin(async move {
                if pg {
                    pg::notes().await.map(|r| r.to_compare())
                } else {
                    my::notes().await.map(|r| r.to_compare())
                }
            })
        }),
        ("notesByAuthor", |pg, input| {
            Box::pin(async move {
                let a = in_i64(input, "authorId");
                if pg {
                    pg::notes_by_author(a).await.map(|r| r.to_compare())
                } else {
                    my::notes_by_author(a).await.map(|r| r.to_compare())
                }
            })
        }),
        ("usersWithFilteredRelations", |pg, _input| {
            Box::pin(async move {
                if pg {
                    pg::users_with_filtered_relations()
                        .await
                        .map(|r| r.to_compare())
                } else {
                    my::users_with_filtered_relations()
                        .await
                        .map(|r| r.to_compare())
                }
            })
        }),
        ("createPost", |pg, input| {
            Box::pin(async move {
                let (id, a, t, s, c) = (
                    in_opt_i64(input, "id"),
                    in_opt_i64(input, "authorId"),
                    in_opt_str(input, "title"),
                    in_opt_str(input, "status"),
                    in_opt_str(input, "createdAt"),
                );
                if pg {
                    pg::create_post(id, a, t, s, c)
                        .await
                        .map(|r| r.to_compare())
                } else {
                    my::create_post(id, a, t, s, c)
                        .await
                        .map(|r| r.to_compare())
                }
            })
        }),
        ("renamePost", |pg, input| {
            Box::pin(async move {
                let (t, id) = (in_opt_str(input, "title"), in_i64(input, "id"));
                if pg {
                    pg::rename_post(t, id).await.map(|r| r.to_compare())
                } else {
                    my::rename_post(t, id).await.map(|r| r.to_compare())
                }
            })
        }),
        ("removePost", |pg, input| {
            Box::pin(async move {
                let id = in_i64(input, "id");
                if pg {
                    pg::remove_post(id).await.map(|r| r.to_compare())
                } else {
                    my::remove_post(id).await.map(|r| r.to_compare())
                }
            })
        }),
        ("createPostReturning", |pg, input| {
            Box::pin(async move {
                let (id, a, t, s, c) = (
                    in_opt_i64(input, "id"),
                    in_opt_i64(input, "authorId"),
                    in_opt_str(input, "title"),
                    in_opt_str(input, "status"),
                    in_opt_str(input, "createdAt"),
                );
                if pg {
                    pg::create_post_returning(id, a, t, s, c)
                        .await
                        .map(|r| r.to_compare())
                } else {
                    my::create_post_returning(id, a, t, s, c)
                        .await
                        .map(|r| r.to_compare())
                }
            })
        }),
        ("renamePostReturning", |pg, input| {
            Box::pin(async move {
                let (t, id) = (in_opt_str(input, "title"), in_i64(input, "id"));
                if pg {
                    pg::rename_post_returning(t, id)
                        .await
                        .map(|r| r.to_compare())
                } else {
                    my::rename_post_returning(t, id)
                        .await
                        .map(|r| r.to_compare())
                }
            })
        }),
        ("removePostReturning", |pg, input| {
            Box::pin(async move {
                let id = in_i64(input, "id");
                if pg {
                    pg::remove_post_returning(id).await.map(|r| r.to_compare())
                } else {
                    my::remove_post_returning(id).await.map(|r| r.to_compare())
                }
            })
        }),
        ("createDoc", |pg, input| {
            Box::pin(async move {
                let (d, t) = (in_opt_str(input, "docId"), in_opt_str(input, "title"));
                if pg {
                    pg::create_doc(d, t).await.map(|r| r.to_compare())
                } else {
                    my::create_doc(d, t).await.map(|r| r.to_compare())
                }
            })
        }),
        ("createLine", |pg, input| {
            Box::pin(async move {
                let (o, l, s) = (
                    in_opt_i64(input, "orderId"),
                    in_opt_i64(input, "lineNo"),
                    in_opt_str(input, "sku"),
                );
                if pg {
                    pg::create_line(o, l, s).await.map(|r| r.to_compare())
                } else {
                    my::create_line(o, l, s).await.map(|r| r.to_compare())
                }
            })
        }),
        ("restatusPostsReturning", |pg, input| {
            Box::pin(async move {
                let (s, a) = (in_opt_str(input, "status"), in_i64(input, "authorId"));
                if pg {
                    pg::restatus_posts_returning(s, a)
                        .await
                        .map(|r| r.to_compare())
                } else {
                    my::restatus_posts_returning(s, a)
                        .await
                        .map(|r| r.to_compare())
                }
            })
        }),
        ("removePostsByAuthorReturning", |pg, input| {
            Box::pin(async move {
                let a = in_i64(input, "authorId");
                if pg {
                    pg::remove_posts_by_author_returning(a)
                        .await
                        .map(|r| r.to_compare())
                } else {
                    my::remove_posts_by_author_returning(a)
                        .await
                        .map(|r| r.to_compare())
                }
            })
        }),
        ("typedRows", |pg, _input| {
            Box::pin(async move {
                if pg {
                    pg::typed_rows().await.map(|r| r.to_compare())
                } else {
                    my::typed_rows().await.map(|r| r.to_compare())
                }
            })
        }),
        ("removeTags", |pg, input| {
            Box::pin(async move {
                let ids = in_i64s(input, "ids");
                if pg {
                    pg::remove_tags(ids).await.map(|r| r.to_compare())
                } else {
                    my::remove_tags(ids).await.map(|r| r.to_compare())
                }
            })
        }),
        ("removeTagsReturning", |pg, input| {
            Box::pin(async move {
                let ids = in_i64s(input, "ids");
                if pg {
                    pg::remove_tags_returning(ids).await.map(|r| r.to_compare())
                } else {
                    my::remove_tags_returning(ids).await.map(|r| r.to_compare())
                }
            })
        }),
        ("createTags", |pg, input| {
            Box::pin(async move {
                if pg {
                    pg::create_tags(
                        in_opt_i64s(input, "rows_id"),
                        in_opt_i64s(input, "rows_post_id"),
                        in_opt_strs(input, "rows_label"),
                    )
                    .await
                    .map(|r| r.to_compare())
                } else {
                    let rows = in_records(input)
                        .iter()
                        .map(|r| my::CreateTagsRecord {
                            id: in_opt_i64(r, "id"),
                            post_id: in_opt_i64(r, "post_id"),
                            label: in_opt_str(r, "label").map(str::to_string),
                        })
                        .collect();
                    my::create_tags(rows).await.map(|r| r.to_compare())
                }
            })
        }),
        ("createTagsReturning", |pg, input| {
            Box::pin(async move {
                if pg {
                    pg::create_tags_returning(
                        in_opt_i64s(input, "rows_id"),
                        in_opt_i64s(input, "rows_post_id"),
                        in_opt_strs(input, "rows_label"),
                    )
                    .await
                    .map(|r| r.to_compare())
                } else {
                    let rows = in_records(input)
                        .iter()
                        .map(|r| my::CreateTagsReturningRecord {
                            id: in_opt_i64(r, "id"),
                            post_id: in_opt_i64(r, "post_id"),
                            label: in_opt_str(r, "label").map(str::to_string),
                        })
                        .collect();
                    my::create_tags_returning(rows)
                        .await
                        .map(|r| r.to_compare())
                }
            })
        }),
        ("relabelTagsReturning", |pg, input| {
            Box::pin(async move {
                if pg {
                    pg::relabel_tags_returning(
                        in_opt_i64s(input, "rows_id"),
                        in_opt_strs(input, "rows_label"),
                    )
                    .await
                    .map(|r| r.to_compare())
                } else {
                    let rows = in_records(input)
                        .iter()
                        .map(|r| my::RelabelTagsReturningRecord {
                            id: in_opt_i64(r, "id"),
                            label: in_opt_str(r, "label").map(str::to_string),
                        })
                        .collect();
                    my::relabel_tags_returning(rows)
                        .await
                        .map(|r| r.to_compare())
                }
            })
        }),
        ("renameNote", |pg, input| {
            Box::pin(async move {
                let (b, id) = (in_opt_str(input, "body"), in_i64(input, "id"));
                if pg {
                    pg::rename_note(b, id).await.map(|r| r.to_compare())
                } else {
                    my::rename_note(b, id).await.map(|r| r.to_compare())
                }
            })
        }),
        ("removeNote", |pg, input| {
            Box::pin(async move {
                let id = in_i64(input, "id");
                if pg {
                    pg::remove_note(id).await.map(|r| r.to_compare())
                } else {
                    my::remove_note(id).await.map(|r| r.to_compare())
                }
            })
        }),
        ("removeNotes", |pg, input| {
            Box::pin(async move {
                let ids = in_i64s(input, "ids");
                if pg {
                    pg::remove_notes(ids).await.map(|r| r.to_compare())
                } else {
                    my::remove_notes(ids).await.map(|r| r.to_compare())
                }
            })
        }),
        ("renameNotes", |pg, input| {
            Box::pin(async move {
                if pg {
                    pg::rename_notes(
                        in_opt_i64s(input, "rows_id"),
                        in_opt_strs(input, "rows_body"),
                    )
                    .await
                    .map(|r| r.to_compare())
                } else {
                    let rows = in_records(input)
                        .iter()
                        .map(|r| my::RenameNotesRecord {
                            body: in_opt_str(r, "body").map(str::to_string),
                            id: in_opt_i64(r, "id"),
                        })
                        .collect();
                    my::rename_notes(rows).await.map(|r| r.to_compare())
                }
            })
        }),
        ("createStamps", |pg, input| {
            Box::pin(async move {
                if pg {
                    pg::create_stamps(in_opt_i64s(input, "rows_id"), in_opt_strs(input, "rows_at"))
                        .await
                        .map(|r| r.to_compare())
                } else {
                    let rows = in_records(input)
                        .iter()
                        .map(|r| my::CreateStampsRecord {
                            at: in_opt_str(r, "at").map(str::to_string),
                            id: in_opt_i64(r, "id"),
                        })
                        .collect();
                    my::create_stamps(rows).await.map(|r| r.to_compare())
                }
            })
        }),
        ("moveStamps", |pg, input| {
            Box::pin(async move {
                if pg {
                    pg::move_stamps(in_opt_i64s(input, "rows_id"), in_opt_strs(input, "rows_at"))
                        .await
                        .map(|r| r.to_compare())
                } else {
                    let rows = in_records(input)
                        .iter()
                        .map(|r| my::MoveStampsRecord {
                            at: in_opt_str(r, "at").map(str::to_string),
                            id: in_opt_i64(r, "id"),
                        })
                        .collect();
                    my::move_stamps(rows).await.map(|r| r.to_compare())
                }
            })
        }),
        ("stampsAt", |pg, input| {
            Box::pin(async move {
                let at = in_opt_str(input, "at").expect("at");
                if pg {
                    pg::stamps_at(at).await.map(|r| r.to_compare())
                } else {
                    my::stamps_at(at).await.map(|r| r.to_compare())
                }
            })
        }),
        ("stampsIn", |pg, input| {
            Box::pin(async move {
                let times = in_opt_strs(input, "times").into_iter().flatten().collect();
                if pg {
                    pg::stamps_in(times).await.map(|r| r.to_compare())
                } else {
                    my::stamps_in(times).await.map(|r| r.to_compare())
                }
            })
        }),
    ];

    /// Compares the corpus against [`DISPATCH`]: how many DISTINCT entries it uses, and which of them
    /// have no arm (with the vector count each would have failed). One walk, and the only place that
    /// comparison is made — `run` asserts it before connecting, and `--check-coverage` reports it.
    fn entry_coverage(vectors: &[J]) -> (usize, Vec<(String, usize)>) {
        let mut counts: Vec<(String, usize)> = Vec::new();
        for v in vectors {
            let Some(e) = v.get("entry").and_then(J::as_str) else {
                continue;
            };
            match counts.iter_mut().find(|(name, _)| name == e) {
                Some((_, n)) => *n += 1,
                None => counts.push((e.to_string(), 1)),
            }
        }
        counts.sort_by(|a, b| a.0.cmp(&b.0));
        let missing = counts
            .iter()
            .filter(|(e, _)| !DISPATCH.iter().any(|(name, _)| name == e))
            .cloned()
            .collect();
        (counts.len(), missing)
    }

    /// Runs one vector's endpoint. The catch-all is kept as a runtime guard, but it is no longer the
    /// only thing between a missed endpoint and a live-DB failure: `run` asserts coverage from this
    /// same table before connecting.
    async fn call_entry(dialect: &str, entry: &str, input: &J) -> Result<J, BehaviorError> {
        match DISPATCH.iter().find(|(name, _)| *name == entry) {
            Some((_, f)) => f(dialect == "postgres", input).await,
            None => Err(BehaviorError::new(
                "UNKNOWN_ENTRY",
                format!("unknown entry {entry:?}"),
            )),
        }
    }

    // ── the statements of a call, as they go to the database ──────────────────────────────────────────

    /// Notes every statement and its values. The BEGIN and the COMMIT around a write are the caller's, and no part of
    /// a vector.
    struct Tap(Arc<Mutex<Vec<J>>>);
    impl SqlHook for Tap {
        async fn wrap(
            &self,
            sql: &str,
            params: &[Value],
            next: Next<'_>,
        ) -> Result<SeamResult, SqlFailure> {
            if sql != "BEGIN" && sql != "COMMIT" {
                self.0
                    .lock()
                    .unwrap()
                    .push(stmt_j(sql, params.iter().map(param_to_j).collect()));
            }
            next.run(sql, params).await
        }
    }

    // ── param + wire lowering to the plain JSON tree canon compares ───────────────────────────────────

    /// Lower ONE driver-bound param (a bc [`Value`]) to the plain tree. An IN-list / batch array rides
    /// as a [`Value::Arr`] here — the runtime binds it to the driver per dialect INTERNALLY (PG native
    /// array, MySQL `json_each`/`JSON_TABLE` JSON text), which the expected side reflects as a JSON
    /// array (PG) or a JSON-document string (MySQL); [`normalize_json_param`] reconciles the two by
    /// parsing the expected string, so the runner needs NO dialect branch and NO array re-encode.
    fn param_to_j(v: &Value) -> J {
        match v {
            Value::Null => J::Null,
            Value::Bool(b) => J::Bool(*b),
            Value::Int(i) => J::Number(Number::from(*i)),
            Value::Float(f) => num_f64(*f),
            Value::Str(s) => J::String(s.clone()),
            Value::Arr(a) => J::Array(a.iter().map(param_to_j).collect()),
            Value::Obj(o) => J::Object(
                o.iter()
                    .map(|(k, val)| (k.clone(), param_to_j(val)))
                    .collect(),
            ),
        }
    }

    /// Lower ONE read cell ([`WireValue`]) to the plain tree — used for the post-write DB-state assertion,
    /// which reads through the driver directly.
    fn wire_to_j(w: &WireValue) -> J {
        match w {
            WireValue::Null => J::Null,
            WireValue::Bool(b) => J::Bool(*b),
            WireValue::Int(i) => J::Number(Number::from(*i)),
            WireValue::Float(f) => num_f64(*f),
            WireValue::Str(s) => J::String(s.to_string()),
            WireValue::Row(r) => J::Object(
                r.entries
                    .iter()
                    .map(|(k, v)| (k.to_string(), wire_to_j(v)))
                    .collect(),
            ),
            WireValue::List(l) => J::Array(l.items.iter().map(wire_to_j).collect()),
        }
    }

    /// Parse a param that is a JSON-DOCUMENT string (the `?`-bound json_each / JSON_TABLE payload MySQL
    /// binds an IN-list / batch-record array as ONE JSON text) into its structural value, so canon
    /// compares it by CONTENT with keys sorted — exactly as canon already compares every result / DB-
    /// state object. It runs on BOTH the observed and the expected param (so it never changes WHICH
    /// statements match; it only stops a param's JSON key ORDER from mattering). This is the go leg's
    /// `normalizeJSONParam` twin: the module bc generates writes a record in the order of its
    /// declared type (id,label,post_id) whereas the TS reference the corpus was captured from
    /// keeps the order of the input (id,post_id,label) — the SAME logical param (JSON_TABLE extracts by
    /// `$.name`, never by position). A wrong value, a missing/extra key, or a non-JSON param still fails.
    fn normalize_json_param(p: J) -> J {
        if let J::String(s) = &p {
            let t = s.trim_start();
            if t.starts_with('[') || t.starts_with('{') {
                if let Ok(parsed) = serde_json::from_str::<J>(s) {
                    return parsed;
                }
            }
        }
        p
    }

    /// One `{sql, params}` statement, with each param JSON-normalized (both observed + expected pass
    /// through here, so the normalization is symmetric).
    fn stmt_j(sql: &str, params: Vec<J>) -> J {
        let params: Vec<J> = params.into_iter().map(normalize_json_param).collect();
        let mut o = Map::new();
        o.insert("sql".to_string(), J::String(sql.to_string()));
        o.insert("params".to_string(), J::Array(params));
        J::Object(o)
    }

    // ── one vector ────────────────────────────────────────────────────────────────────────────────────

    struct Leg {
        dialect: &'static str,
        ctx: ExecutionContext,
        schema: Vec<String>,
    }

    impl Leg {
        async fn reseed(&self) -> Result<(), SqlFailure> {
            for sql in &self.schema {
                raw_execute(&self.ctx, sql, &[], true).await?;
            }
            Ok(())
        }

        /// The endpoint's result, inside a transaction when it writes.
        async fn call(&self, v: &J) -> Result<J, BehaviorError> {
            let entry = v.get("entry").and_then(J::as_str).unwrap_or("");
            let empty = J::Object(Map::new());
            let input = v.get("input").unwrap_or(&empty);
            if v.get("expectedDbState").is_none() {
                return with_ambient_context(&self.ctx, call_entry(self.dialect, entry, input))
                    .await;
            }
            let dialect = TxDialect::parse(self.dialect)?;
            transaction(&self.ctx, dialect, &TransactionOptions::default(), |_| {
                call_entry(self.dialect, entry, input)
            })
            .await
        }

        /// What is wrong with `result`, and with the state it left.
        async fn check(&self, v: &J, result: Result<J, BehaviorError>, problems: &mut Vec<String>) {
            match result {
                Err(e) => problems.push(format!("threw: {} ({})", e.message, e.code)),
                Ok(result) => {
                    // The FULL typed result (nested children + their values, #150).
                    let want = canon(v.get("expectedResult").unwrap_or(&J::Null));
                    if canon(&result) != want {
                        problems.push(format!("result {} != {want}", canon(&result)));
                    }
                }
            }
            for s in v
                .get("expectedDbState")
                .and_then(J::as_array)
                .into_iter()
                .flatten()
            {
                let query = s.get("query").and_then(J::as_str).unwrap_or("");
                let want = canon(s.get("rows").unwrap_or(&J::Null));
                match raw_query(&self.ctx, query, &[]).await {
                    Ok(rows) => {
                        let got = canon(&J::Array(rows.iter().map(wire_to_j).collect()));
                        if got != want {
                            problems.push(format!("db-state '{query}': {got} != {want}"));
                        }
                    }
                    Err(e) => {
                        problems.push(format!("db-state '{query}' query error: {}", e.message))
                    }
                }
            }
        }

        /// Runs the vector twice, each time on the seeded state: as an application does, where the rows are read in the
        /// form the driver gives them; and with a middleware, which sees the statements and gets the rows as wire values.
        async fn run(&self, v: &J) -> Result<Vec<String>, SqlFailure> {
            let mut problems = Vec::new();
            self.reseed().await?;
            let result = self.call(v).await;
            self.check(v, result, &mut problems).await;

            self.reseed().await?;
            let seen = Arc::new(Mutex::new(Vec::new()));
            let result = with_middleware_scope(async {
                use_middleware(&create_middleware(Some(Tap(seen.clone())), None::<fn()>));
                self.call(v).await
            })
            .await;
            self.check(v, result, &mut problems).await;

            let statement = |s: &J| {
                let params = s
                    .get("params")
                    .and_then(J::as_array)
                    .cloned()
                    .unwrap_or_default();
                stmt_j(s.get("sql").and_then(J::as_str).unwrap_or(""), params)
            };
            let want = v
                .get("expectedStatements")
                .and_then(J::as_array)
                .map(|a| a.iter().map(statement).collect());
            let (got, want) = (
                canon(&J::Array(seen.lock().unwrap().clone())),
                canon(&J::Array(want.unwrap_or_default())),
            );
            if got != want {
                problems.push(format!("statements {got} != {want}"));
            }
            Ok(problems)
        }

        async fn run_all(&self, vectors: &[&J]) -> (usize, usize) {
            eprintln!(
                "\nlivedb-{0} — {1} vectors (real {0})",
                self.dialect,
                vectors.len()
            );
            let (mut pass, mut fail) = (0usize, 0usize);
            for v in vectors {
                let name = v.get("name").and_then(J::as_str).unwrap_or("?");
                let problems = self
                    .run(v)
                    .await
                    .unwrap_or_else(|e| vec![format!("seed: {}", e.message)]);
                if problems.is_empty() {
                    pass += 1;
                    eprintln!("  ok  {name}");
                } else {
                    fail += 1;
                    eprintln!("  XX  {name}\n      {}", problems.join("; "));
                }
            }
            (pass, fail)
        }
    }

    // ── connection config (env-driven; matches the python leg's defaults + docker-compose.livedb.yml) ──

    fn env_or(k: &str, def: &str) -> String {
        std::env::var(k)
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| def.to_string())
    }

    fn pg_conn() -> String {
        format!(
            "host={} port={} user={} password={} dbname={} sslmode=disable",
            env_or("TEST_DB_HOST", "localhost"),
            env_or("TEST_DB_PORT", "5433"),
            env_or("TEST_DB_USER", "testuser"),
            env_or("TEST_DB_PASSWORD", "testpass"),
            env_or("TEST_DB_NAME", "testdb"),
        )
    }

    fn mysql_url() -> String {
        format!(
            "mysql://{}:{}@{}:{}/{}",
            env_or("TEST_MYSQL_USER", "testuser"),
            env_or("TEST_MYSQL_PASSWORD", "testpass"),
            env_or("TEST_MYSQL_HOST", "127.0.0.1"),
            env_or("TEST_MYSQL_PORT", "3307"),
            env_or("TEST_MYSQL_DB", "testdb"),
        )
    }

    fn print_summary(pg: (usize, usize), my: (usize, usize), version_mismatch: bool) {
        let summary = serde_json::json!({
            "lang": "rust-livedb",
            "suites": {
                "livedb-pg": {"pass": pg.0, "fail": pg.1},
                "livedb-mysql": {"pass": my.0, "fail": my.1},
            },
            "total_pass": pg.0 + my.0,
            "total_fail": pg.1 + my.1,
            "version_mismatch": version_mismatch,
        });
        println!("{summary}");
    }

    // ── main ─────────────────────────────────────────────────────────────────────────────────────────

    pub fn run() -> i32 {
        eprintln!("litedbmodel SCP LIVE-DB conformance — Rust runner (bc-generated modules, real PG + MySQL)");

        let corpus_path = std::env::var("LITEDBMODEL_LIVEDB_VECTORS").unwrap_or_default();
        if corpus_path.is_empty() {
            eprintln!("FATAL: LITEDBMODEL_LIVEDB_VECTORS is not set");
            return 2;
        }
        let data = match std::fs::read_to_string(&corpus_path) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("FATAL: cannot read corpus {corpus_path}: {e}");
                return 2;
            }
        };
        let corpus: J = match serde_json::from_str(&data) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("FATAL: cannot parse corpus: {e}");
                return 2;
            }
        };
        if corpus.get("corpusVersion").and_then(J::as_i64) != Some(SUPPORTED_CORPUS_VERSION) {
            eprintln!(
                "FAIL-CLOSED: corpusVersion {:?} != {SUPPORTED_CORPUS_VERSION}",
                corpus.get("corpusVersion")
            );
            print_summary((0, 0), (0, 0), true);
            return 2;
        }

        let schema: Vec<String> = corpus
            .get("schema")
            .and_then(J::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|s| s.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let all_vectors: &[J] = corpus
            .get("vectors")
            .and_then(J::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let vectors_of = |d: &str| -> Vec<&J> {
            all_vectors
                .iter()
                .filter(|v| v.get("dialect").and_then(J::as_str) == Some(d))
                .collect()
        };

        // Every entry the corpus uses has an arm — asserted HERE, with the corpus parsed and no driver
        // connected yet, which is the only point where the question is both answerable and free. An
        // endpoint added to conformance/harness.ts needs a new arm in `DISPATCH` AND an
        // `impl_to_compare!` for its outType; without this the missing arm reached `call_entry`'s
        // catch-all and surfaced as a failing VECTOR, after docker was up and the other three language
        // legs had run. `--check-coverage` stops here, so the same assertion is a gate needing no server
        // (#222). (The `impl_to_compare!` half is a trait-bound COMPILE error — `cargo clippy -p
        // livedb_runner --features livedb --all-targets`.)
        let (used, missing) = entry_coverage(all_vectors);
        let check_only = std::env::args().nth(1).as_deref() == Some("--check-coverage");
        if !missing.is_empty() {
            eprintln!(
                "FAIL-CLOSED: {} of the {used} entries this corpus uses have NO arm in DISPATCH:",
                missing.len()
            );
            for (entry, n) in &missing {
                eprintln!("    {entry}   ({n} vector(s))");
            }
            eprintln!("Add each to `DISPATCH` in rust/livedb_runner/src/main.rs.");
            if !check_only {
                print_summary((0, 0), (0, 0), true);
            }
            return 2;
        }
        if check_only {
            println!(
                "✅ rust livedb runner: every one of the {used} entries the {}-vector corpus uses has an arm in DISPATCH ({} arms declared)",
                all_vectors.len(),
                DISPATCH.len()
            );
            return 0;
        }

        let runtime = match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
        {
            Ok(r) => r,
            Err(e) => {
                eprintln!("FATAL: no tokio runtime — {e}");
                return 3;
            }
        };
        let legs = runtime.block_on(async {
            let pg = PostgresDriver::connect(&pg_conn())?;
            let my = MysqlDriver::connect(&mysql_url()).await?;
            let leg = |dialect, ctx| Leg {
                dialect,
                ctx,
                schema: schema.clone(),
            };
            let legs = [
                leg("postgres", for_driver(Arc::new(pg))),
                leg("mysql", for_driver(Arc::new(my))),
            ];
            for leg in &legs {
                raw_query(&leg.ctx, "SELECT 1", &[]).await?;
            }
            Ok::<_, SqlFailure>(legs)
        });
        let [pg, my] = match legs {
            Ok(legs) => legs,
            Err(e) => {
                eprintln!("FATAL: database unreachable — {}", e.message);
                return 3;
            }
        };
        let pg_tally = runtime.block_on(pg.run_all(&vectors_of("postgres")));
        let my_tally = runtime.block_on(my.run_all(&vectors_of("mysql")));

        let total_pass = pg_tally.0 + my_tally.0;
        let total_fail = pg_tally.1 + my_tally.1;
        eprintln!(
            "\n{total_pass} passed, {total_fail} failed / {} live-DB vectors",
            total_pass + total_fail
        );
        print_summary(pg_tally, my_tally, false);
        i32::from(total_fail > 0)
    }
}
