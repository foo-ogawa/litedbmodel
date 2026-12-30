// litedbmodel SCP LIVE-DB conformance — the Rust leg (#36 WS7g; leaf/emitter cutover #141, #163).
//
// What runs here is the module bc GENERATED for this language from the SAME declaration the TS leg
// runs (conformance/declarations.ts → lowerBehaviors → `bc generate --lang rust-typed-native`, one
// module per dialect in `src/gen/<dialect>.rs`, written by conformance/gen-livedb.ts). Nothing
// is replayed from a serialized bundle: a leaf-executed module needs a LIVE in-process handle, which
// is why the recorder-era bundle-replay model is gone.
//
// The ONLY hand-wiring is what makes the generated modules callable as a HARNESS (CLAUDE.md §3.1): the
// leaf transport (`execute_sql`) resolves the ambient context a `with_ambient_context` scope installs, so
// each entry is invoked by its SIGNATURE inside that scope; the `callEntry` switch is the sanctioned
// signature-direct call table on `vector.entry`, not a per-endpoint exec seam.
//
// Every vector is compared against what the TS leg observed on the SAME database for the SAME dialect
// (conformance/vectors-livedb/livedb.json): the ORDERED statements the leaf handed the driver (captured
// by a SQL-level middleware), the
// FULL nested typed result (relation children and their field VALUES included — a row count is not a
// check, #150), and the resulting DB state for a write.
//
// REAL DBs, no mock, NO silent skip: if PG or MySQL is unreachable this ERRORS OUT LOUDLY (exit 3).
// SQLite is a database file in the temporary directory, removed when the runner ends.
// Emits the machine-readable JSON summary the orchestrator expects as its LAST stdout line:
//
//   {"lang":"rust-livedb","suites":{"livedb-sqlite":{..},"livedb-pg":{..},"livedb-mysql":{..}},"total_pass",...}
//
// Exit: 0 all pass, 1 any fail, 2 corpus-version mismatch / usage, 3 DB unreachable.

// The live-DB drivers (PostgresDriver / MysqlDriver) are behind the runtime's `livedb` feature, so the
// runner is only meaningful with `--features livedb` (the LEGS invocation always passes it, and the
// runner is kept out of the default build). Without it, fail LOUDLY.
// @implements GEN-2
#[cfg(not(feature = "livedb"))]
fn main() {
    eprintln!("FATAL: livedb_runner must be built with --features livedb");
    std::process::exit(2);
}

// The bc-generated covered modules, one per dialect (emitter OUTPUT — never hand-edited). The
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
    pub mod sqlite;
}

// @implements GEN-2, GEN-15
#[cfg(feature = "livedb")]
fn main() {
    std::process::exit(imp::run());
}

#[cfg(feature = "livedb")]
mod imp {
    #[cfg(test)]
    mod hooks;

    /// The tests of this crate seed the same tables: one runs at a time.
    #[cfg(test)]
    pub(crate) static TABLES: std::sync::Mutex<()> = std::sync::Mutex::new(());

    use std::sync::{Arc, Mutex};

    use litedbmodel_runtime::internal::ExecDdl;
    use litedbmodel_runtime::internal::WireValue;
    use litedbmodel_runtime::{
        create_middleware, for_driver, use_middleware, with_ambient_context,
        with_ambient_transaction, BehaviorError, Driver, LimitExceededError, MysqlDriver,
        PostgresDriver, SqlFailure, SqlHookFn, SqlNext, SqliteDriver, Value,
    };
    use serde_json::{Map, Number, Value as J};

    /// The corpus schema version this leg supports (harness CORPUS_VERSION — fail-closed on a mismatch,
    /// exactly as the python/php/go legs do).
    // @implements GEN-2, GEN-15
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

    // @implements GEN-2, GEN-15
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
    // @implements GEN-2, GEN-15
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

    // @implements GEN-2, GEN-15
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

    // @implements GEN-2, GEN-15
    trait ToCompare {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J;

        /// It with the relations `want` has, each read as an application reads it: by the method of the row.
        // @implements GEN-2, REL-8
        fn with(&self, _want: &J) -> Result<J, BehaviorError> {
            Ok(self.to_compare())
        }
    }

    // @implements GEN-2, GEN-15
    impl ToCompare for bool {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            J::Bool(*self)
        }
    }
    // @implements GEN-2, GEN-15
    impl ToCompare for f64 {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            num_f64(*self)
        }
    }
    // @implements GEN-2, GEN-15
    impl ToCompare for i64 {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            J::Number(Number::from(*self))
        }
    }
    // @implements GEN-2, GEN-15
    impl ToCompare for String {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            J::String(self.clone())
        }
    }
    // @implements GEN-2, GEN-15
    impl<T: ToCompare> ToCompare for Option<T> {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            match self {
                Some(v) => v.to_compare(),
                None => J::Null,
            }
        }
        // @implements GEN-2, REL-8
        fn with(&self, want: &J) -> Result<J, BehaviorError> {
            self.as_ref().map_or(Ok(J::Null), |v| v.with(want))
        }
    }
    // @implements GEN-2, GEN-15
    impl<T: ToCompare> ToCompare for &T {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            (*self).to_compare()
        }
        // @implements GEN-2, REL-8
        fn with(&self, want: &J) -> Result<J, BehaviorError> {
            (*self).with(want)
        }
    }
    // @implements GEN-2, GEN-15
    impl<T: ToCompare> ToCompare for &[T] {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            J::Array(self.iter().map(ToCompare::to_compare).collect())
        }
        // @implements GEN-2, REL-8
        fn with(&self, want: &J) -> Result<J, BehaviorError> {
            let rows = self.iter().enumerate();
            rows.map(|(i, row)| row.with(&want[i]))
                .collect::<Result<_, _>>()
                .map(J::Array)
        }
    }
    // @implements GEN-2, GEN-15
    impl<T: ToCompare> ToCompare for Vec<T> {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            self.as_slice().to_compare()
        }
        // @implements GEN-2, REL-8
        fn with(&self, want: &J) -> Result<J, BehaviorError> {
            self.as_slice().with(want)
        }
    }

    // @implements GEN-2, GEN-15
    impl ToCompare for () {
        // @implements GEN-2, GEN-15
        fn to_compare(&self) -> J {
            J::Null
        }
    }

    // @implements GEN-2, GEN-15
    /// The name of the declaration that the generated code has as `name`: a word of the language is written `r#type` or `self_`.
    // @implements GEN-2, GEN-15
    macro_rules! declared {
        ($name:ident) => {
            match stringify!($name) {
                "self_" => "self",
                "super_" => "super",
                name => name.trim_start_matches("r#"),
            }
        };
    }

    // @implements GEN-2, GEN-15
    macro_rules! impl_to_compare {
        ($($row:ident { $($f:ident),+ $(; $($relation:ident),+)? })+) => {
            $(impl ToCompare for g::$row {
                fn to_compare(&self) -> J {
                    let mut o = Map::new();
                    $( o.insert(declared!($f).to_string(), self.$f.to_compare()); )+
                    J::Object(o)
                }
                fn with(&self, want: &J) -> Result<J, BehaviorError> {
                    let mut o = Map::new();
                    $( o.insert(declared!($f).to_string(), self.$f.with(&want[declared!($f)])?); )+
                    $($( if let Some(of) = want.get(declared!($relation)) {
                        o.insert(declared!($relation).to_string(), self.$relation()?.with(of)?);
                    } )+)?
                    Ok(J::Object(o))
                }
            })+
        };
    }

    // ── the input of a vector, as the arguments of a generated function ─────────────────────────────────

    // @implements GEN-2, GEN-15
    trait FromInput {
        // @implements GEN-2, GEN-15
        fn from_input(v: &J) -> Self;
    }
    // @implements GEN-2, GEN-15
    impl FromInput for i64 {
        // @implements GEN-2, GEN-15
        fn from_input(v: &J) -> Self {
            // An integer past 2^53, which a JSON number of the corpus cannot hold, is tagged.
            let tagged = || v["$bigint"].as_str()?.parse().ok();
            v.as_i64().or_else(tagged).expect("an integer")
        }
    }
    // @implements GEN-2, GEN-15
    impl FromInput for f64 {
        // @implements GEN-2, GEN-15
        fn from_input(v: &J) -> Self {
            v.as_f64().expect("a number")
        }
    }
    // @implements GEN-2, GEN-15
    impl FromInput for bool {
        // @implements GEN-2, GEN-15
        fn from_input(v: &J) -> Self {
            v.as_bool().expect("a boolean")
        }
    }
    // @implements GEN-2, GEN-15
    impl FromInput for String {
        // @implements GEN-2, GEN-15
        fn from_input(v: &J) -> Self {
            v.as_str().expect("a string").to_string()
        }
    }
    // @implements GEN-2, GEN-15
    impl<T: FromInput> FromInput for Option<T> {
        // @implements GEN-2, GEN-15
        fn from_input(v: &J) -> Self {
            (!v.is_null()).then(|| T::from_input(v))
        }
    }
    // @implements GEN-2, GEN-15
    impl<T: FromInput> FromInput for Vec<T> {
        // @implements GEN-2, GEN-15
        fn from_input(v: &J) -> Self {
            v.as_array()
                .expect("a list")
                .iter()
                .map(T::from_input)
                .collect()
        }
    }

    // @implements GEN-2, GEN-15
    macro_rules! impl_from_input {
        ($($row:ident { $($f:ident),+ })+) => {
            $(impl FromInput for g::$row {
                fn from_input(v: &J) -> Self {
                    g::$row { $( $f: FromInput::from_input(&v[declared!($f)]) ),+ }
                }
            })+
        };
    }

    // ── the generated functions, by the entry of a vector ───────────────────────────────────────────────

    /// Calls a generated function with the input of a vector, and reads the relations its expected result has, twice.
    // @implements GEN-2, GEN-15
    type EntryFn = fn(&J, &J) -> Result<J, BehaviorError>;

    // @implements GEN-2, GEN-15
    macro_rules! entries {
        ($($name:ident($($arg:ident),*))+) => {
            pub const ENTRIES: &[(&str, EntryFn)] = &[
                $((stringify!($name), |_input, want| {
                    let given = g::$name($(FromInput::from_input(&_input[declared!($arg)])),*)?;
                    let read = given.with(want)?;
                    assert_eq!(given.with(want)?, read, "the relations read again");
                    Ok(read)
                }),)+
            ];
        };
    }

    /// The declaration, as each dialect's module has it: the rows its functions give and take, and the functions. The set of
    /// them is a value, so that [`entry_coverage`] can say what it misses before a single query runs.
    // @implements GEN-2, GEN-15
    macro_rules! dialect {
        ($leg:ident, $module:ident) => {
            mod $leg {
                use super::*;
                use crate::gen::$module as g;

                impl_to_compare! {
                    ConfPost { author_id, created_at, id, status, title ; author, tags }
                    PageConfPost { id, title ; tags }
                    PageGivenConfPost { id, title ; tags }
                    SelectUpperConfPost { id, title ; tags }
                    SelectRenamedConfPost { id, title ; tags }
                    SelectCoalescedConfPost { id, title ; tags }
                    SelectDistinctConfPost { status }
                    SelectSpacedConfPost { id, title ; tags }
                    SelectJoinedConfPost { id, title ; tags }
                    PostsByIdsConfPost { id, title ; tags }
                    PageOfAuthorsConfPost { author_id, id, status, title ; author, tags }
                    ConfNote { archived, author_id, body, id }
                    FeedConfPost { author_id, id, status, title ; author, tags }
                    PagedFeedConfPost { author_id, id, status, title ; author, tags }
                    OptionalOnlyFeedConfPost { author_id, id, status ; author, tags }
                    EitherFeedConfPost { author_id, id, status ; author, tags }
                    QuotedOrderFeedConfPost { author_id, id, status, title ; author, tags }
                    QuotedWhereOrderFeedConfPost { id, status, title ; tags }
                    ConfFirstTwo { author_id, id, status, title }
                    UsersPostedConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersNotPostedConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithPostConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithoutPostConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    SomeUsersPostedConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    ConfPostsOf { author_id, id, title }
                    ConfUser { id, name, post_count ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersOfPartsConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersOfPostsConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    CountedUser { id, name, post_count }
                    UsersWithPostsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    ConfTag { id, label, post_id }
                    PostsReadResult { id, posts }
                    ConfMember { group_id, id ; badges, item, items, lastItems, otherItems, profile }
                    ConfPlainMember { group_id, id }
                    ConfItem { group_id, id, member_id ; member }
                    ConfProfile { bio, id, member_id, mentor_id ; mentor }
                    BiosReadResult { bio, id }
                    AuthorsReadResult { author, id }
                    UserWithPostsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithFilteredRelationsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithCappedPostsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithUncappedPostsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithTopPostsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    ConfTyped { flag, id, label, ts }
                    StampsAtConfStamp { id }
                    StampsInConfStamp { id }
                    ConfSlot { at, id, room ; bookings, keptBookings, lastQueriedByAt, lastQueriedByRoom, queriedByAt, queriedById, queriedByRoom, roomBookings }
                    ConfQueriedBooking { at, id, room, slot_id }
                    ConfKeptBooking { at, id, room }
                    ConfSwitch { id, level, lit ; lampsByBoth, lampsByLevel, lampsByLit, lastLampByBoth }
                    ConfLamp { id, level, lit }
                    p_Option { class, ctx, def, echo, err, r#fn, id, lambda, self_, r#type ; r#async, r#match, r#return }
                    p_Result { r#fn, id, nil, params, super_, this ; r#yield }
                    p_Vec { class, class_, class__, global, handlers, input, property ; from, import }
                    DelVec { class, class_ }
                    List { class, id, this ; is }
                    ConfPayer { amount, at, code, exact, id, part, uid, word ; lastPaidByWord, paidByAmount, paidByAmountAndAt, paidByAt, paidByCode, paidByExact, paidByPartAndWord, paidByUid, paidByWord }
                    ConfPayment { amount, at, code, exact, id, part, uid, word ; payerByWord }
                    PayersReadResult { id, paid }
                    PaymentsReadResult { id, payer }
                    ConfBooking { at, id, room }
                    TagRow { id, label, post_id }
                    CreateTagsLabelledRows { id, post_id }
                    ConfTagPkeyResult { key, values }
                    ShiftTagsRows { id, label }
                    CreateFileConfFile { id }
                    CreateFilesRows { body, id }
                    CreateFilesConfFile { id }
                    ReplaceFilesRows { body, id }
                    ReplaceFilesConfFile { id }
                    NoteBody { body, id }
                    ConfNotePkeyResult { key, values }
                    NoteMove { archived, author_id, body, id }
                    TagMove { id, label }
                    StampRow { at, id }
                    ConfPostPkeyResult { key, values }
                    ConfDocPkeyResult { key, values }
                    ConfLinePkeyResult { key, values }
                    TagLabel { id, label }
                    AccountOfResult { email, id, name, origin }
                    MatchingPartsConfPart { id }
                    PartsByHelpersConfPart { id }
                    PostsTaggedConfPost { id, title ; tags }
                    ConfNewestTagged { author, id, note }
                    PhraseRow { body, id }
                    ConfPhrase { body, id }
                    EitherPageConfPost { id ; tags }
                    StampsWrittenAtConfStamp { id }
                    StampsWrittenAfterConfStamp { id }
                    NewestPostOfConfPost { id, title ; tags }
                    PostsOfIdsConfPost { id, title ; tags }
                    PostsOfIdOrSqlConfPost { id, title ; tags }
                    PostsOfTitleOrSqlConfPost { id, title ; tags }
                    PostsOfNeitherTitleConfPost { id, title ; tags }
                    FilesOfBodiesRows { body, id }
                    FilesNotOfBodiesRows { body, id }
                    RemoveFilesOfBodiesRows { body, id }
                    RemoveFilesNotOfBodiesRows { body, id }
                    FilesOfBodiesConfFile { id }
                    FilesNotOfBodiesConfFile { id }
                    BlobsOfKeysKeys { data, part }
                    BlobsOfKeysConfBlob { note, part }
                    BlobsOfSomeKeysConfBlob { note, part }
                    NoteBlobsRows { data, note, part }
                    NoteBlobsReturningRows { data, note, part }
                    ConfBlobKey { data, part }
                    ConfBlobPkeyResult { key, values }
                    PostsInSqlConfPost { id, title ; tags }
                    PostsNotInSqlConfPost { id, title ; tags }
                    FirstTwoPageConfFirstTwo { id, title }
                    ConfAuthorReport { author, author_id, first_at, posts, statuses, total }
                    FirstTwoKeyedConfFirstTwo { id, title }
                    ReportKeyedConfAuthorReport { author, author_id }
                    ConfMessageStat { first_at, from_box, last_at, n, to_box }
                    ConfReadStat { n, to_box }
                    ConfMessageBounds { first_at, last_at, n }
                    ConfPostCount { author_id, posts }
                    ConfLineView { line_no, order_id, sku }
                    UsersBySubqueriesConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithoutNoteConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    PartsBetweenConfPart { id }
                    PartsOfKindPageConfPart { id }
                    PartsOfHeightPageConfPart { id }
                    PartsNamedLikePageConfPart { id }
                    PartsOfDepthPageConfPart { id }
                    PartsNotGonePageConfPart { id }
                    UsersWithPostOfStatusPageConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithAnyNoteConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    ConfName { id, name }
                    EntriesConfEntry { id, title }
                    ConfPostAuthor { author_id }
                    MatesReadResult { now, old }
                    ConfShelf { Body, area, r#class, code, id, zone ; labels }
                    ConfMate { id, team ; pals }
                    ConfOldMate { id, team ; pals }
                    TokensReadResult { id, last, parts, uses }
                    ConfToken { id, part, token ; lastPartUse, lastTokenUse, partUses, tokenUses }
                    ConfTokenUse { id, part, token ; tokenOf }
                    WritersReadResult { authors, id, posts }
                    ConfWriterNewPostsConfNewPost { author_id, id }
                    ConfWriterOldPostsConfNewPost { author_id, id }
                    ConfWriterFirstPostConfNewPost { author_id, id }
                    ConfWriterNewPostConfNewPost { author_id, id }
                    ConfWriter { id ; asAuthor, asLastAuthor, firstPost, newPost, newPosts, oldPosts }
                    TagChange { id, label }
                    AccountChange { email, id, name, origin }
                    CreateTagsAndRemoveConfPost { id, title ; tags }
                    CreateTagsAndRemoveResult { posts, tags }
                    WrittenTagsResult { again, none, removed, renamed }
                    ConfLine { line_no, order_id, sku }
                    PostsOfStatusesConfPost { id, status ; tags }
                    LineRow { line_no, order_id }
                    CardRow { doc, id }
                    Card { mark, phone, place, title }
                    Place { city, zip }
                    Paper { closed, mark, notes, part, serial, shown, size, tags, title }
                    PaperNotes { body }
                    PaperPart { name, notes, sizes }
                    PaperRow { doc, id }
                    ConfPaper { doc, id }
                    TagDraft { id, label, post_id }
                    ConfAccountPkeyResult { key, values }
                    ConfCappedPost { author_id, id, title }
                    UsersWithLimitedPostsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    UsersWithRelationLimitsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    ConfAuthorTotals { id, newest, posts }
                    SettingRow { amount, id, label }
                    SettingChange { amount, id, label, note }
                    ConfSetting { amount, id, label, note }
                    SettingsOfEitherConfSetting { id }
                    ConfBox { id, owner_id, room, spot ; owner, ownerNotes, ownerSeal, place, placeLines, placeSeal }
                    ConfLot { at, code, due, flag, id }
                    LotNotesEitherConfLotNote { id }
                    LotNotesEitherNotConfLotNote { id }
                    ConfLabel { id, kind, label }
                    ConfRate { g, k, name ; uses, groupUses, lastUse }
                    ConfRateUse { g, id, name, rate_k }
                    ConfRatePkeyResult { key, values }
                    RatesOfKeysConfRate { name }
                    SumsOfConfSum { name }
                    SumsNotOfConfSum { name }
                    ConfOwner { id, name }
                    ConfPlace { name, room, spot }
                    ConfSeal { id, owner_id, room, spot }
                    ConfPlainBox { id, owner_id, room, spot }
                    ConfWord { id, note, word ; uses }
                    ConfWordUse { id, word }
                    WordRow { id, note, word }
                    WordUseRow { id, word }
                    PostsByCastsConfPost { id, status ; tags }
                    PostsByIdsJoinedConfPost { id, title ; tags }
                    ConfPlainUser { id, name, post_count }
                    ConfLink { id, name ; user }
                    ConfTableTitle { author_id, created_at, id, status }
                    ConfModelSubtitle { author_id, created_at, id, status, subtitle, title }
                    UsersWithPostsByIdsConfUser { id, name ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    SampleData { items }
                    SampleItem { flag, label }
                    ConfColumnSample { amount, at, body, data, day, flag, flags, id, ints, n, numbers, ratio, raw, texts, times, uid }
                    ColumnSampleRow { amount, at, body, data, day, flag, flags, id, ints, n, numbers, ratio, raw, texts, times, uid }
                    ArraysRow { flags, id, ints, numbers, texts, times }
                    CreateArraysConfColumnSample { flags, id, ints, numbers, texts, times }
                    ChangeArraysConfColumnSample { flags, id, ints, numbers, texts, times }
                    KeyRow { at, n }
                    ConfKeySample { at, n }
                    RoundTripKeysResult { keyed, matched }
                    PostsByTuplesConfPost { id ; tags }
                    PostsByMixedBoundsConfPost { id ; tags }
                    MatchingPartsPageConfPart { id }
                    UsersBySubqueriesPageConfUser { id ; cappedPosts, fittingPosts, freedPosts, latestNote, limitedPosts, livePosts, modelSubtitlePosts, namedPosts, notes, perParentPosts, postCount, posts, tableTitlePosts, topPosts, uncappedPosts, unnarrowedPosts }
                    ConfBig { body, id, n }
                    BigRow { body, id, n }
                    EntriesInOrderConfEntry { id, title }
                    ConfReader { id, name ; ownNote, ownNotes, sameNote }
                    ConfBadge { id, label, member_id }
                    ConfOtherItem { id, member_id }
                }
                impl_from_input! {
                    CreateLampsRows { id, level, lit }
                    PrintRows { r#fn, id, nil, params, super_, this }
                    ExceptRows { class, class_, class__, global, handlers, input }
                    CreateDefaultSettingsRows { id, note }
                    ExecRows { doc, id }
                    RaiseRows { class, global }
                    Route { class, from }
                    RelevelLampsRows { id, level }
                    SwitchLampsOfLevelsRows { level, lit }
                    LampsOfKeysKeys { level, lit }
                    BookingsOfKeysKeys { at, room }
                    BlobsOfSomeKeysKeys { data, part }
                    ArraysRow { flags, id, ints, numbers, texts, times }
                    BlobsOfKeysKeys { data, part }
                    NoteBlobsRows { data, note, part }
                    NoteBlobsReturningRows { data, note, part }
                    FilesOfBodiesRows { body, id }
                    FilesNotOfBodiesRows { body, id }
                    RemoveFilesOfBodiesRows { body, id }
                    RemoveFilesNotOfBodiesRows { body, id }
                    BigRow { body, id, n }
                    ColumnSampleRow { amount, at, body, data, day, flag, flags, id, ints, n, numbers, ratio, raw, texts, times, uid }
                    KeyRow { at, n }
                    SampleData { items }
                    SampleItem { flag, label }
                    SettingRow { amount, id, label }
                    SettingChange { amount, id, label, note }
                    WordRow { id, note, word }
                    WordUseRow { id, word }
                    TagRow { id, label, post_id }
                    CreateTagsLabelledRows { id, post_id }
                    ShiftTagsRows { id, label }
                    RenameSumsRows { id, name }
                    AddRatesRows { g, k, name }
                    AddRatesOnceRows { g, k, name }
                    CreateFilesRows { body, id }
                    ReplaceFilesRows { body, id }
                    NoteBody { body, id }
                    StampRow { at, id }
                    TagLabel { id, label }
                    NoteMove { archived, author_id, body, id }
                    TagMove { id, label }
                    PhraseRow { body, id }
                    LineRow { line_no, order_id }
                    Place { city, zip }
                    Card { mark, phone, place, title }
                    CardRow { doc, id }
                    TagChange { id, label }
                    AccountChange { email, id, name, origin }
                    TagDraft { id, label, post_id }
                    CountedUser { id, name, post_count }
                }
                entries! {
                    posts(authorId)
                    postsTop()
                    postsFrom()
                    page(limit, offset)
                    postsByIds(ids)
                    pageGiven(limit, offset)
                    selectUpper()
                    selectRenamed()
                    selectCoalesced()
                    selectDistinct()
                    selectTableStar()
                    selectSpaced()
                    selectJoined()
                    pageOfAuthors(authorIds, limit, offset, status)
                    postsByIdsJoined(ids, limit)
                    lastOfStatuses(statuses)
                    firstNotesOf(authorIds)
                    feed(authorId, status, since)
                    pagedFeed(authorId, limit, offset, minId, status)
                    eitherFeed(authorId, status, title)
                    optionalOnlyFeed(authorId, status)
                    quotedOrderFeed(authorId, limit, minId)
                    quotedWhereOrderFeed(status)
                    viewFeed(status)
                    usersWithPosts()
                    authorsRead()
                    usersIn(ids)
                    userOf(id)
                    postsIn(ids)
                    membersIn(ids)
                    slotsIn(ids)
                    switchesIn(ids)
                    r#match(ids)
                    r#yield(ids)
                    lambda(r#type, self_)
                    global(words)
                    del(words)
                    is(ids)
                    except(rows)
                    raise(rows)
                    exec(rows)
                    r#move(id, r#type, r#fn, self_, def, err, ctx)
                    print(rows)
                    import(sql, params, input)
                    shelvesIn(ids)
                    matesIn(ids)
                    oldMatesIn(ids)
                    matesRead()
                    tokensIn(ids)
                    tokenUsesIn(ids)
                    tokensRead()
                    writersIn(ids)
                    writersRead()
                    payersIn(ids)
                    paymentsIn(ids)
                    payersRead()
                    paymentsRead()
                    createLamp(id, lit, level)
                    createLamps(rows)
                    relevelLamps(rows)
                    switchLampsOfLevels(rows)
                    switchLampsAt(level, lit)
                    removeLampsAt(levels)
                    lampsAt(level)
                    lampsAtLevels(levels)
                    lampsOfKeys(keys)
                    bookingsOfKeys(keys)
                    blobsOfSomeKeys(keys)
                    itemsIn(ids)
                    profilesIn(ids)
                    biosRead()
                    members()
                    plainMembers()
                    postsRead()
                    userWithPosts(id)
                    postOfAuthor(id)
                    postsWithAuthor()
                    notes()
                    notesByAuthor(authorId)
                    usersWithFilteredRelations()
                    membersOf(groupId)
                    itemsOf(memberIds, groupId)
                    typedRows()
                    stampsAt(at)
                    stampsIn(times)
                    slotsWithBookings()
                    createPost(id, authorId, title, status, createdAt)
                    renamePost(title, id)
                    renamePostInTransaction(title, id, tries)
                    renameUnpublished(id, title)
                    removePost(id)
                    createTags(rows)
                    createTagsLabelled(rows, label)
                    shiftTags(rows, by)
                    createFile(id, body)
                    createFiles(rows, sought)
                    replaceFiles(id, body, rows, sought)
                    removeTags(ids)
                    renameNote(body, id)
                    removeNote(id)
                    removeNotes(ids)
                    renameNotes(rows)
                    renameNotesReturning(rows)
                    moveNotes(rows)
                    moveTags(rows)
                    createStamps(rows)
                    moveStamps(rows)
                    createPostReturning(id, authorId, title, status, createdAt)
                    renamePostReturning(title, id)
                    removePostReturning(id)
                    restatusPostsReturning(status, authorId)
                    removePostsByAuthorReturning(authorId)
                    createDoc(docId, title)
                    createLine(orderId, lineNo, sku)
                    createTagsReturning(rows)
                    createNewTagsReturning(rows)
                    relabelTagsReturning(rows)
                    removeTagsReturning(ids)
                    accountOf(email)
                    renameAccount(id, name)
                    saveAccount(id, email, name)
                    matchingParts(above, below, low, high, unequal, pattern, unlike, kinds, others)
                    partsByHelpers(kinds)
                    postsTagged(label, minTag, title)
                    newestTaggedOf(author)
                    phrasesWith(rows, text)
                    eitherPage(above, status, authorId, limit, offset)
                    stampsWrittenAt(first, at, second, later)
                    stampsWrittenAfter(first, at, second, later)
                    newestPostOf(authorId)
                    postsOfIds(ids)
                    noteBlobsReturning(rows)
                    noteBlobs(rows)
                    blobsOfKeys(keys)
                    removeTagsNotInSql(ids)
                    removeTagsInSql(ids)
                    postsNotInSql(ids)
                    postsInSql(ids)
                    filesOfBodies(rows, bodies)
                    filesNotOfBodies(rows, bodies)
                    removeFilesOfBodies(rows, bodies)
                    removeFilesNotOfBodies(rows, bodies)
                    postsOfNeitherTitle(title)
                    postsOfTitleOrSql(title)
                    postsOfIdOrSql(id)
                    plainUsers()
                    postsByMixedBounds(first, end)
                    postsByTuples(first, end)
                    postsWithAuthorCount(ids)
                    readerWithNotes(id)
                    readersWithNotes()
                    relationUsers()
                    removeBig(id)
                    removeBigs(ids)
                    roundTripColumns(row)
                    changeArrays(rows, changes)
                    createArrays(rows)
                    roundTripKeys(rows, n, at)
                    updateByMixedBounds(first, end, title)
                    usersBySubqueriesPage(titles, other, limit, offset)
                    usersWithModelSubtitle()
                    usersWithPostCount(ids)
                    usersWithPostsByIds(ids)
                    usersWithTableTitle()
                    boxesAlone(ids)
                    boxesWithAll(ids)
                    changeSetting(id, note, label, amount)
                    changeSettings(rows)
                    changeSettingsOf(note, amount)
                    countSettings(note)
                    createNotedSettings(rows)
                    createDefaultSetting(id, note)
                    createDefaultSettings(rows)
                    createSetting(id, note, label, amount)
                    createSettings(rows)
                    plainBoxes(ids)
                    removeSettingsOf(note, label)
                    settingsOf(note, label)
                    settingsOfEither(note, label)
                    wordsByTemplate(word, words, use)
                    wordsLike(word, words, unlike)
                    wordsWithUses(words)
                    writeWord(word, id, note, renamed, gone)
                    writeWords(rows, changed, saved, uses, gone)
                    bigOf(id)
                    bigsOfIds(ids)
                    bigsOfN(n)
                    bigsOfNs(ns)
                    changeBig(id, n, body)
                    changeBigs(rows)
                    countByMixedBounds(first, end)
                    countNotesOf(authorId)
                    createBig(id, n, body)
                    createBigs(rows)
                    declaredPosts(ids)
                    deleteByMixedBounds(first, end)
                    entriesInOrder()
                    itemsWithMember(ids)
                    linksWithUser(ids)
                    matchingPartsPage(above, below, low, high, unequal, pattern, unlike, kinds, others, limit, offset)
                    memberRelations(ids)
                    newestNoteOf(authorId)
                    notesOfIds(ids)
                    countPosts(status)
                    firstTwoPage(minId, limit, offset)
                    authorReport(since, until, authors, limit, offset)
                    countReported(since, until, posts)
                    messageStats(since)
                    messageStatsOf(since, toBox, limit, offset)
                    readStats(since)
                    messageBounds(since)
                    rawPostCounts(since)
                    postCountsOfView(posts)
                    usersBySubqueries(titles, other)
                    usersWithoutNote(body)
                    partsBetween(first, end)
                    usersWithPostOfStatusPage(status, limit, offset)
                    partsNotGonePage(limit, offset)
                    partsOfDepthPage(low, high, limit, offset)
                    partsNamedLikePage(pattern, limit, offset)
                    partsOfHeightPage(low, below, limit, offset)
                    partsOfKindPage(kind, limit, offset)
                    rawNotes(minId)
                    usersWithAnyNote()
                    namesOf(id)
                    entries()
                    writeEntries(id, title, createdAt, renamedId, renamed)
                    postAuthors()
                    createArchivedNote(id, authorId, body)
                    saveNote(id, authorId, body)
                    stampNow(id, clearedId)
                    createTwoTags(id, otherId, postId, label, otherLabel)
                    relabelTwoTags(id, otherId, label, otherLabel)
                    relabelTagsInSlices(rows)
                    createTagsAndRemove(rows, gone)
                    writtenTags(id, label, gone, absent)
                    writtenByDdl()
                    linesOf(orderId, lineNo, otherOrderId, otherLineNo)
                    postsOfStatuses(id, status, otherId)
                    relineLines(lineNo, sku, otherSku)
                    removeLines(rows)
                    relineBySkus(sku)
                    removeBySkus()
                    linesBySkus(all)
                    ratesWithUses()
                    ratesOfKeys(keys)
                    addRates(rows)
                    addRatesOnce(rows)
                    renameRates(keys, to, g)
                    removeRates(keys, g)
                    sumsOf(ids)
                    sumsNotOf(ids)
                    renameSums(rows)
                    removeSums(ids)
                    lotsOfCodes(codes)
                    lotsNotOfDays(days)
                    lotsOfTimes(times)
                    lotsNotOfFlags(flags)
                    lotsOfAny(codes, days, times)
                    lotsJoinedByCodes(codes)
                    lotsJoinedByTimes(at, times)
                    lotsJoinedNotByTimes(at, times)
                    lotsJoinedButOf(codes, times)
                    lotNotesEither(codes, times, id)
                    lotNotesEitherNot(codes, id)
                    removeLotNotesEither(codes, id)
                    lotsKeyedByCode(first, second, code)
                    lotsKeyedByDay(first, second, day)
                    firstTwoKeyed(first, second, title)
                    reportKeyed(since, until, first, second, author)
                    recodeLots(codes, to)
                    removeLotsNotOfDays(days)
                    removeLotsOfTimes(times)
                    labelsCast(n)
                    removePickedLines()
                    viewedLines()
                    relabelTagsGiven(rows)
                    relabelTagsGivenInSlices(rows)
                    saveAccountsInSlices(rows)
                    writeCards(id, doc, otherId, other, rows)
                    postsByCasts(id, ids, status)
                    writeByLists(ids, others, label)
                    createNewDoc(docId, title)
                    createNewTagDrafts(rows)
                    saveAccountReturning(id, email, name)
                    saveTagsReturning(rows)
                    linesOfKeys(rows)
                    cappedPostsOf(authorId)
                    cappedPage(limit)
                    usersWithCappedPosts()
                    usersWithLimitedPosts()
                    usersWithRelationLimits()
                    queryOfAuthor(authorId, minId, limit, offset)
                    authorTotals(minId)
                    changeUser(id, name, post_count)
                    createCountedUsers(rows)
                    postsOfQuery(authorId, limit, title)
                    removePosts(ids, status)
                    removePostsOfEither(ids, authorId, status)
                    removeUsersNotPosted(status)
                    removeUsersWithPost(status)
                    renameUsersPosted(to, status)
                    renameUsersWithoutPost(to, status)
                    retitlePosts(ids, to, status)
                    retitlePostsOfEither(ids, to, authorId, status)
                    someUsersPosted(minId, limit, name, status)
                    usersNotPosted(status, title)
                    usersOfParts(gone, kind)
                    usersOfPosts(status, title)
                    usersPosted(status, title)
                    usersWithNarrowedPosts()
                    usersWithPost(status, title)
                    usersWithoutPost(status, title)
                }
            }
        };
    }
    // @implements GEN-2, GEN-15
    dialect!(lite, sqlite);
    // @implements GEN-2, GEN-15
    dialect!(pg, postgres);
    // @implements GEN-2, GEN-15
    dialect!(my, mysql);

    /// Compares the corpus against the entries: how many DISTINCT entries it uses, and which of them
    /// have no arm (with the vector count each would have failed). One walk, and the only place that
    /// comparison is made — `run` asserts it before connecting, and `--check-coverage` reports it.
    // @implements GEN-2, GEN-15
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
            .filter(|(e, _)| {
                !pg::ENTRIES
                    .iter()
                    .any(|(name, _)| name.trim_start_matches("r#") == e)
            })
            .cloned()
            .collect();
        (counts.len(), missing)
    }

    /// The fields of the `LimitExceededError` in the causes of `failure`; null when there is none.
    // @implements GEN-2, GEN-15, LIMIT-1
    fn limit_error(failure: Option<&BehaviorError>) -> J {
        let causes = std::iter::successors(
            failure.map(|f| f as &(dyn std::error::Error + 'static)),
            |e| e.source(),
        );
        let Some(e) = causes
            .filter_map(|e| e.downcast_ref::<LimitExceededError>())
            .next()
        else {
            return J::Null;
        };
        let mut out = serde_json::json!({ "name": "LimitExceededError", "limit": e.limit, "count": e.count, "context": e.context });
        if let Some(model) = &e.model {
            out["model"] = J::from(model.clone());
        }
        if let Some(relation) = &e.relation {
            out["relation"] = J::from(relation.clone());
        }
        out
    }

    /// Calls the function of one vector.
    // @implements GEN-2, GEN-15
    fn call_entry(dialect: &str, entry: &str, input: &J, want: &J) -> Result<J, BehaviorError> {
        let entries = match dialect {
            "sqlite" => lite::ENTRIES,
            "postgres" => pg::ENTRIES,
            _ => my::ENTRIES,
        };
        match entries
            .iter()
            .find(|(name, _)| name.trim_start_matches("r#") == entry)
        {
            Some((_, f)) => f(input, want),
            None => Err(BehaviorError::new(
                "UNKNOWN_ENTRY",
                format!("unknown entry {entry:?}"),
            )),
        }
    }

    // ── statement TAP: the SQL the leaf transport handed the driver ────────────────────────────────────
    //
    // A SQL-level middleware on the runtime's OWN seam, as the go, php and python legs: the dynamic (SKIP) WHERE
    // already assembled and `?`→`$N` already rendered.

    // @implements GEN-2, GEN-15
    type Log = Arc<Mutex<Vec<(String, Vec<Value>)>>>;

    // @implements GEN-2, GEN-15
    fn record(log: &Log) {
        let log = log.clone();
        use_middleware(&create_middleware::<(), _, fn() -> ()>(
            Some(SqlHookFn(
                move |sql: &str, params: &[Value], next: &SqlNext| {
                    log.lock().unwrap().push((sql.to_string(), params.to_vec()));
                    next(sql, params)
                },
            )),
            None,
        ));
    }

    // ── param + wire lowering to the plain JSON tree canon compares ───────────────────────────────────

    /// Lower ONE param of a statement (a bc [`Value`]) to the plain tree. A list is a [`Value::Arr`] on PostgreSQL and its
    /// JSON text on the others, as the hook is given it; [`normalize_json_param`] parses the text, of the expected side too.
    // @implements GEN-2, GEN-15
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
    // @implements GEN-2, GEN-15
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
    // @implements GEN-2, GEN-15
    fn normalize_json_param(p: J) -> J {
        if let J::Bool(b) = p {
            return J::from(i64::from(b)); // to a database without a boolean they are the same
        }
        if let J::String(s) = &p {
            let t = s.trim_start();
            if t.starts_with('[') || t.starts_with('{') {
                if let Ok(parsed) = serde_json::from_str::<J>(s) {
                    return listed(parsed);
                }
            }
        }
        listed(p)
    }

    /// A list as its [`bits`]; the driver gives one as it is, the corpus as its text.
    // @implements GEN-2
    fn listed(p: J) -> J {
        match p {
            J::Array(items) => J::Array(items.into_iter().map(bits).collect()),
            p => p,
        }
    }

    /// An element of a list, a tuple of keys, or a record of a batch: JSON_TABLE reads `true` and `1` as one value of a column.
    // @implements GEN-2
    fn bits(v: J) -> J {
        let bit = |x: J| match x {
            J::Bool(b) => J::from(i64::from(b)),
            x => x,
        };
        match v {
            J::Object(record) => J::Object(record.into_iter().map(|(k, x)| (k, bit(x))).collect()),
            J::Array(tuple) => J::Array(tuple.into_iter().map(bit).collect()),
            v => bit(v),
        }
    }

    /// One `{sql, params}` statement, with each param JSON-normalized (both observed + expected pass
    /// through here, so the normalization is symmetric).
    // @implements GEN-2, GEN-15
    fn stmt_j(sql: &str, params: Vec<J>) -> J {
        let params: Vec<J> = params.into_iter().map(normalize_json_param).collect();
        let mut o = Map::new();
        o.insert("sql".to_string(), J::String(sql.to_string()));
        o.insert("params".to_string(), J::Array(params));
        J::Object(o)
    }

    // ── one vector ────────────────────────────────────────────────────────────────────────────────────

    // @implements GEN-2, GEN-15
    fn run_vector(driver: &dyn Driver, log: &Log, v: &J) -> (bool, String) {
        let dialect = v.get("dialect").and_then(J::as_str).unwrap_or("");
        let entry = v.get("entry").and_then(J::as_str).unwrap_or("");
        let empty = J::Object(Map::new());
        let input = v.get("input").unwrap_or(&empty);
        let want = v.get("expectedResult").unwrap_or(&J::Null);

        let ctx = for_driver(driver);
        let mut observed: Vec<(String, Vec<Value>)> = Vec::new();
        let mut call = || {
            log.lock().unwrap().clear();
            let result = call_entry(dialect, entry, input, want);
            observed = std::mem::take(&mut *log.lock().unwrap()); // before COMMIT, which runs through the same seam
            result
        };
        let result = with_ambient_context(&ctx, || {
            if v.get("expectedDbState").is_some() {
                with_ambient_transaction(&ctx, call)
            } else {
                call()
            }
        });

        let fails = serde_json::json!({ "$fails": true }); // with the error of its own language
        let mut failure: Option<BehaviorError> = None;
        let result = match result {
            Ok(r) => r,
            Err(e) if v.get("expectedResult") == Some(&fails) => {
                failure = Some(e);
                fails
            }
            Err(e) => return (false, format!("threw: {} ({})", e.message, e.code)),
        };

        let mut problems: Vec<String> = Vec::new();

        if let Some(want) = v.get("expectedError") {
            let got = limit_error(failure.as_ref());
            if canon(&got) != canon(want) {
                problems.push(format!(
                    "error {} from {:?} != {}",
                    canon(&got),
                    failure.as_ref().map(|e| (&e.code, &e.message)),
                    canon(want)
                ));
            }
        }

        // Statements.
        let got_stmts = J::Array(
            observed
                .iter()
                .map(|(sql, params)| stmt_j(sql, params.iter().map(param_to_j).collect()))
                .collect(),
        );
        let want_stmts = J::Array(
            v.get("expectedStatements")
                .and_then(J::as_array)
                .map(|a| {
                    a.iter()
                        .map(|s| {
                            let sql = s.get("sql").and_then(J::as_str).unwrap_or("");
                            let params = s
                                .get("params")
                                .and_then(J::as_array)
                                .cloned()
                                .unwrap_or_default();
                            stmt_j(sql, params)
                        })
                        .collect()
                })
                .unwrap_or_default(),
        );
        if v.get("expectedStatements").is_some() && canon(&got_stmts) != canon(&want_stmts) {
            problems.push(format!(
                "statements {} != {}",
                canon(&got_stmts),
                canon(&want_stmts)
            ));
        }

        // The FULL typed result (nested children + their values, #150).
        let empty_result = J::Null;
        let want_result = v.get("expectedResult").unwrap_or(&empty_result);
        if canon(&result) != canon(want_result) {
            problems.push(format!(
                "result {} != {}",
                canon(&result),
                canon(want_result)
            ));
        }

        // DB state after a write, read directly on the inner driver (OFF the seam).
        if let Some(states) = v.get("expectedDbState").and_then(J::as_array) {
            for s in states {
                let query = s.get("query").and_then(J::as_str).unwrap_or("");
                let want_rows = s.get("rows").cloned().unwrap_or(J::Null);
                match driver.prepare(query).all(&[]) {
                    Ok(rows) => {
                        let got_rows = J::Array(rows.iter().map(wire_to_j).collect());
                        if canon(&got_rows) != canon(&want_rows) {
                            problems.push(format!(
                                "db-state '{query}': {} != {}",
                                canon(&got_rows),
                                canon(&want_rows)
                            ));
                        }
                    }
                    Err(e) => {
                        problems.push(format!("db-state '{query}' query error: {}", e.message))
                    }
                }
            }
        }

        (problems.is_empty(), problems.join("; "))
    }

    // ── one leg ──────────────────────────────────────────────────────────────────────────────────────

    /// Reseed + run every vector of `dialect`. `reseed` reapplies the schema DDL on the concrete driver
    /// (a driver-inherent `exec_ddl`, off the tap) so each vector starts from the SAME seeded state the
    /// TS leg captured from.
    // @implements GEN-2, GEN-15
    fn run_leg(
        dialect: &str,
        driver: &dyn Driver,
        reseed: &dyn Fn(bool) -> Result<(), SqlFailure>,
        vectors: &[&J],
    ) -> (usize, usize) {
        eprintln!(
            "\nlivedb-{dialect} — {} vectors (real {dialect})",
            vectors.len()
        );
        let log = Log::default();
        record(&log);
        let (mut pass, mut fail) = (0usize, 0usize);
        for v in vectors {
            let name = v.get("name").and_then(J::as_str).unwrap_or("?");
            if let Err(e) = reseed(pass == 0) {
                fail += 1;
                eprintln!("  XX  {name}\n      seed: {}", e.message);
                continue;
            }
            let (ok, detail) = run_vector(driver, &log, v);
            if ok {
                pass += 1;
                eprintln!("  ok  {name}");
            } else {
                fail += 1;
                eprintln!("  XX  {name}\n      {detail}");
            }
        }
        (pass, fail)
    }

    // ── connection config (env-driven; matches the python leg's defaults + docker-compose.livedb.yml) ──

    // @implements GEN-2, CONF-1
    fn env_or(k: &str, def: &str) -> String {
        std::env::var(k)
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| def.to_string())
    }

    // @implements GEN-2, CONF-1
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

    // @implements GEN-2, CONF-1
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

    // @implements GEN-2, GEN-15
    fn print_summary(
        lite: (usize, usize),
        pg: (usize, usize),
        my: (usize, usize),
        version_mismatch: bool,
    ) {
        let summary = serde_json::json!({
            "lang": "rust-livedb",
            "suites": {
                "livedb-sqlite": {"pass": lite.0, "fail": lite.1},
                "livedb-pg": {"pass": pg.0, "fail": pg.1},
                "livedb-mysql": {"pass": my.0, "fail": my.1},
            },
            "total_pass": lite.0 + pg.0 + my.0,
            "total_fail": lite.1 + pg.1 + my.1,
            "version_mismatch": version_mismatch,
        });
        println!("{summary}");
    }

    // ── main ─────────────────────────────────────────────────────────────────────────────────────────

    // @implements GEN-2, GEN-15
    pub fn run() -> i32 {
        std::env::set_var("TZ", "UTC"); // the zone the corpus is recorded in
        eprintln!("litedbmodel SCP LIVE-DB conformance — Rust runner (bc-generated modules, SQLite file + real PG + MySQL)");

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
            print_summary((0, 0), (0, 0), (0, 0), true);
            return 2;
        }

        // What every database applies, then what this one does.
        let schema_of = |dialect: &str| -> Vec<String> {
            [&corpus["schema"], &corpus["ownSchema"][dialect]]
                .into_iter()
                .filter_map(J::as_array)
                .flatten()
                .filter_map(|s| s.as_str().map(str::to_string))
                .collect()
        };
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

        // A method of conformance/declarations.ts that the corpus calls and the table does not have is a failure of this
        // file: say so before a database is connected.
        let (used, missing) = entry_coverage(all_vectors);
        let check_only = std::env::args().nth(1).as_deref() == Some("--check-coverage");
        if !missing.is_empty() {
            eprintln!(
                "FAIL-CLOSED: {} of the {used} entries this corpus uses are not in the table:",
                missing.len()
            );
            for (entry, n) in &missing {
                eprintln!("    {entry}   ({n} vector(s))");
            }
            eprintln!("Add each to `dialect!` in rust/livedb_runner/src/main.rs.");
            if !check_only {
                print_summary((0, 0), (0, 0), (0, 0), true);
            }
            return 2;
        }
        if check_only {
            println!(
                "✅ rust livedb runner: every one of the {used} entries the {}-vector corpus uses is in the table ({} entries)",
                all_vectors.len(),
                pg::ENTRIES.len()
            );
            return 0;
        }

        let pg_driver = match PostgresDriver::connect(&pg_conn()) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("FATAL: Postgres unreachable — {}", e.message);
                return 3;
            }
        };
        let my_driver = match MysqlDriver::connect(&mysql_url()) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("FATAL: MySQL unreachable — {}", e.message);
                return 3;
            }
        };

        let file =
            std::env::temp_dir().join(format!("litedbmodel-livedb-{}.db", std::process::id()));
        let lite_driver = match SqliteDriver::open(&file.to_string_lossy()) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("FATAL: SQLite cannot open — {}", e.message);
                return 3;
            }
        };
        let lite_schema = schema_of("sqlite");
        let lite_tally = run_leg(
            "sqlite",
            &lite_driver,
            // One transaction: a commit of a database file is a sync to disk.
            &|_| {
                ["BEGIN"]
                    .into_iter()
                    .chain(lite_schema.iter().map(String::as_str))
                    .chain(["COMMIT"])
                    .try_for_each(|s| lite_driver.prepare(s).run(&[]).map(drop))
            },
            &vectors_of("sqlite"),
        );
        drop(lite_driver);
        let _ = std::fs::remove_file(&file);

        let reset_of = |dialect: &str, schema: &[String]| -> Vec<String> {
            serde_json::from_value(corpus["reset"][dialect].clone())
                .unwrap_or_else(|_| schema.to_vec())
        };
        let pg_schema = schema_of("postgres");
        let pg_reset = reset_of("postgres", &pg_schema);
        let pg_tally = run_leg(
            "postgres",
            &pg_driver,
            &|first| pg_driver.exec_ddl(if first { &pg_schema } else { &pg_reset }),
            &vectors_of("postgres"),
        );
        let my_schema = schema_of("mysql");
        let my_reset = reset_of("mysql", &my_schema);
        let my_tally = run_leg(
            "mysql",
            &my_driver,
            &|first| my_driver.exec_ddl(if first { &my_schema } else { &my_reset }),
            &vectors_of("mysql"),
        );

        let total_pass = lite_tally.0 + pg_tally.0 + my_tally.0;
        let total_fail = lite_tally.1 + pg_tally.1 + my_tally.1;
        eprintln!(
            "\n{total_pass} passed, {total_fail} failed / {} live-DB vectors",
            total_pass + total_fail
        );
        print_summary(lite_tally, pg_tally, my_tally, false);
        i32::from(total_fail > 0 || lite_tally.0 == 0 || pg_tally.0 == 0 || my_tally.0 == 0)
    }
}

#[cfg(all(test, feature = "livedb"))]
mod tests {
    // The corpus on the three databases (LITEDBMODEL_LIVEDB=1, like the other live legs).
    #[test]
    fn the_corpus_live() {
        let _tables = super::imp::TABLES.lock();
        assert_eq!(
            std::env::var("LITEDBMODEL_LIVEDB").as_deref(),
            Ok("1"),
            "this suite requires a real database: set LITEDBMODEL_LIVEDB=1 (see livedb-gates.env)"
        );
        if std::env::var_os("LITEDBMODEL_LIVEDB_VECTORS").is_none() {
            let vectors = concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../conformance/vectors-livedb/livedb.json"
            );
            std::env::set_var("LITEDBMODEL_LIVEDB_VECTORS", vectors);
        }
        assert_eq!(
            super::imp::run(),
            0,
            "the log names each vector that failed"
        );
    }
}
