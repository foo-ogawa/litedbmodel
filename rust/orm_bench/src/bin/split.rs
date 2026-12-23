//! 生成コード + runtime だけの費用を、同じ SQL を出す手書きと交互に測る（計測用）。
//!
//! Go 版 `go/lm_bench/lm_orm_native/split_test.go` の Rust 版。
//!
//! * surface `native`: BC の生成関数（`gen/sqlite.rs`）を直接呼ぶ。経路は 生成関数 → leaf（execute_sql /
//!   pluck_keys / group_children）→ seam（exec_context）→ `Driver`。
//! * surface `hand`: 同じ SQL・同じ引数を `Driver` に直接出す手書き。準備済みの文（`Driver::prepare` の結果）を
//!   使い回し、行を生成コードの struct に直接受け、親子は 1 回の走査と HashMap で束ねる。
//! * surface `raw`（層 sqlite だけ）: rusqlite を直接使う手書き。行を `WireValue` に包まない。
//! * 層 `runtime`: `Driver` / `TxConnection` を stub で実装し、文ごとに決まった行を返す（DB なし）。
//! * 層 `sqlite`: 実際の rusqlite の in-memory（`SqliteDriver`）。
//!
//! 使い方: `SPLIT_LAYER=runtime|sqlite [SPLIT_ROUNDS=10] [SPLIT_SCALE=1.0] split` → stdout に CSV。

#![allow(non_snake_case)]

#[path = "../gen/mod.rs"]
mod gen;

use std::alloc::{GlobalAlloc, Layout, System};
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashMap;
use std::fmt::Write as _;
use std::hint::black_box;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Instant;

use litedbmodel_runtime::value_codec::array_param_json;
use litedbmodel_runtime::{
    for_driver, with_ambient_context, with_ambient_transaction, Driver, ExecutionContext,
    PreparedStatement, RunInfo, SqlFailure, SqliteDriver, TxConnection, Value, WireRow, WireValue,
};

use gen::sqlite as g;

// ── 計数つきの確保器: alloc / alloc_zeroed / realloc の回数と要求サイズの合計 ───────────────────────
static ALLOCS: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);

struct Counting;

#[inline(always)]
fn bump(n: usize) {
    // 単一スレッドの計測なので、読んで書く（lock 付きの加算にしない）。
    ALLOCS.store(ALLOCS.load(Relaxed) + 1, Relaxed);
    BYTES.store(BYTES.load(Relaxed) + n as u64, Relaxed);
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        bump(l.size());
        System.alloc(l)
    }
    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        bump(l.size());
        System.alloc_zeroed(l)
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        System.dealloc(p, l)
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, new_size: usize) -> *mut u8 {
        bump(new_size);
        System.realloc(p, l, new_size)
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

// ── process CPU 時間 ─────────────────────────────────────────────────────────────────────────────────
#[repr(C)]
struct Timespec {
    tv_sec: i64,
    tv_nsec: i64,
}

extern "C" {
    fn clock_gettime(clk_id: i32, tp: *mut Timespec) -> i32;
}

#[cfg(target_os = "macos")]
const CLOCK_PROCESS_CPUTIME_ID: i32 = 12;
#[cfg(not(target_os = "macos"))]
const CLOCK_PROCESS_CPUTIME_ID: i32 = 2;

fn cpu_ns() -> u64 {
    let mut ts = Timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: `ts` は有効な書き込み先で、clock_gettime は libc が提供する。
    let rc = unsafe { clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &mut ts) };
    assert_eq!(rc, 0, "clock_gettime(CLOCK_PROCESS_CPUTIME_ID)");
    ts.tv_sec as u64 * 1_000_000_000 + ts.tv_nsec as u64
}

// ── SQL（生成物の sqlite 版と同一。起動時の突き合わせで native と hand が出す文を確かめる） ───────────
const Q_USERS: &str = "SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100";
const Q_UNIQUE: &str = "SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1";
const Q_POSTS: &str = "SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC";
const Q_COMMENTS: &str = "SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC";
const Q_TUSERS: &str = "SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100";
const Q_TPOSTS: &str = "SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, benchmark_tenant_posts.user_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) ORDER BY post_id ASC";
const Q_TCOMMENTS: &str = "SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, benchmark_tenant_comments.post_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) ORDER BY comment_id ASC";
const Q_CREATE: &str = "INSERT INTO benchmark_users (email, name) VALUES (?, ?)";
const Q_MANY: &str = "INSERT INTO benchmark_users (email, name) SELECT json_extract(value, '$.email'), json_extract(value, '$.name') FROM json_each(?)";
const Q_CREATE_RET: &str = "INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id";
const Q_POST_INS: &str = "INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)";

// ── 層 runtime の stub: Driver / TxConnection を実装し、文ごとに決まった行を返す ──────────────────────
fn failure(msg: String) -> SqlFailure {
    SqlFailure {
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: msg,
    }
}

fn wrow(cells: Vec<(&'static str, WireValue)>) -> WireValue {
    WireValue::Row(WireRow {
        entries: cells.into_iter().map(|(k, v)| (Cow::Borrowed(k), v)).collect(),
    })
}

fn wstr(s: String) -> WireValue {
    WireValue::Str(Cow::Owned(s))
}

fn table(n: usize, f: impl Fn(usize) -> WireValue) -> Vec<WireValue> {
    (0..n).map(f).collect()
}

struct StubDb {
    tables: HashMap<&'static str, Vec<WireValue>>,
}

impl StubDb {
    fn new() -> Self {
        let users = table(100, |i| {
            wrow(vec![
                ("id", WireValue::Int(i as i64 + 1)),
                ("email", wstr(format!("user{i}@example.com"))),
                ("name", wstr(format!("User {i}"))),
            ])
        });
        let unique = users[..1].to_vec();
        let posts = table(1000, |i| {
            wrow(vec![
                ("id", WireValue::Int(i as i64 + 1)),
                ("title", wstr(format!("Post title {i}"))),
                ("author_id", WireValue::Int((i % 100) as i64 + 1)),
            ])
        });
        let comments = table(10000, |i| {
            wrow(vec![
                ("id", WireValue::Int(i as i64 + 1)),
                ("body", wstr(format!("Comment body {i}"))),
                ("post_id", WireValue::Int((i % 1000) as i64 + 1)),
            ])
        });
        let tusers = table(100, |i| {
            wrow(vec![
                ("tenant_id", WireValue::Int((i % 10) as i64 + 1)),
                ("user_id", WireValue::Int(i as i64 + 1)),
                ("name", wstr(format!("Tenant user {i}"))),
            ])
        });
        let tposts = table(1000, |i| {
            wrow(vec![
                ("tenant_id", WireValue::Int((i % 100 % 10) as i64 + 1)),
                ("post_id", WireValue::Int(i as i64 + 1)),
                ("user_id", WireValue::Int((i % 100) as i64 + 1)),
                ("title", wstr(format!("Post {i}"))),
            ])
        });
        let tcomments = table(10000, |i| {
            wrow(vec![
                ("tenant_id", WireValue::Int((i % 1000 % 100 % 10) as i64 + 1)),
                ("comment_id", WireValue::Int(i as i64 + 1)),
                ("post_id", WireValue::Int((i % 1000) as i64 + 1)),
                ("body", wstr(format!("Comment {i}"))),
            ])
        });
        let mut tables: HashMap<&'static str, Vec<WireValue>> = HashMap::new();
        tables.insert(Q_USERS, users);
        tables.insert(Q_UNIQUE, unique);
        tables.insert(Q_POSTS, posts);
        tables.insert(Q_COMMENTS, comments);
        tables.insert(Q_TUSERS, tusers);
        tables.insert(Q_TPOSTS, tposts);
        tables.insert(Q_TCOMMENTS, tcomments);
        tables.insert(Q_CREATE_RET, vec![wrow(vec![("id", WireValue::Int(7))])]);
        // 書き込み文は行を返さない（run の応答だけ）。
        tables.insert(Q_CREATE, Vec::new());
        tables.insert(Q_MANY, Vec::new());
        tables.insert(Q_POST_INS, Vec::new());
        StubDb { tables }
    }

    // 応答の行は、実 driver が文ごとに作る行（行ごとの entries の Vec・文字列セルごとの String）と同じ形に
    // 複製して返す。native も hand も `Driver` 経由で同じ経路でこれを受ける。
    fn rows(&self, sql: &str) -> Result<Vec<WireValue>, SqlFailure> {
        self.tables
            .get(sql)
            .cloned()
            .ok_or_else(|| failure(format!("stub: no table for `{sql}`")))
    }

    fn write(&self, sql: &str) -> Result<RunInfo, SqlFailure> {
        if self.tables.contains_key(sql) {
            Ok(RunInfo { changes: 1, last_insert_rowid: 7 })
        } else {
            Err(failure(format!("stub: no write for `{sql}`")))
        }
    }
}

struct StubStmt<'a> {
    db: &'a StubDb,
    sql: String,
}

impl PreparedStatement for StubStmt<'_> {
    fn all(&mut self, _params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.db.rows(&self.sql)
    }
    fn run(&mut self, _params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.db.write(&self.sql)
    }
}

struct StubTx<'a> {
    db: &'a StubDb,
}

impl TxConnection for StubTx<'_> {
    fn execute(&mut self, sql: &str, _params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.db.rows(sql)
    }
    fn run(&mut self, sql: &str, _params: &[Value]) -> Result<RunInfo, SqlFailure> {
        match sql {
            "BEGIN" | "COMMIT" | "ROLLBACK" => Ok(RunInfo { changes: 0, last_insert_rowid: 0 }),
            _ => self.db.write(sql),
        }
    }
    fn release(self: Box<Self>, _poison: bool) -> Result<(), SqlFailure> {
        Ok(())
    }
    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        Ok(())
    }
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        Ok(())
    }
}

impl Driver for StubDb {
    // 実 driver（SqliteDriver::prepare）と同じ形: 文の文字列を持つ箱を 1 つ作る。
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        Box::new(StubStmt { db: self, sql: sql.to_string() })
    }
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        Ok(Box::new(StubTx { db: self }))
    }
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        Ok(Box::new(StubTx { db: self }))
    }
}

// ── 起動時の突き合わせ用: driver が受けた文と引数を記録する包み（計測の区間には使わない） ─────────────
fn call_line(sql: &str, params: &[Value]) -> String {
    let ps: Vec<String> = params
        .iter()
        .map(|p| match p {
            // 実 driver が配列を JSON の文字列に直して束縛するのと同じ見た目に揃える。
            Value::Arr(items) => format!("{:?}", Value::Str(array_param_json(items, false))),
            o => format!("{o:?}"),
        })
        .collect();
    format!("{sql}|{}", ps.join(","))
}

struct Rec<'a> {
    inner: &'a dyn Driver,
    log: RefCell<Vec<String>>,
}

struct RecStmt<'a> {
    log: &'a RefCell<Vec<String>>,
    sql: String,
    inner: Box<dyn PreparedStatement + 'a>,
}

impl PreparedStatement for RecStmt<'_> {
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.log.borrow_mut().push(call_line(&self.sql, params));
        self.inner.all(params)
    }
    fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.log.borrow_mut().push(call_line(&self.sql, params));
        self.inner.run(params)
    }
}

struct RecTx<'a> {
    log: &'a RefCell<Vec<String>>,
    inner: Box<dyn TxConnection + 'a>,
}

impl TxConnection for RecTx<'_> {
    fn execute(&mut self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.log.borrow_mut().push(call_line(sql, params));
        self.inner.execute(sql, params)
    }
    fn run(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.log.borrow_mut().push(call_line(sql, params));
        self.inner.run(sql, params)
    }
    fn release(self: Box<Self>, poison: bool) -> Result<(), SqlFailure> {
        self.inner.release(poison)
    }
    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        self.log.borrow_mut().push(call_line("COMMIT", &[]));
        self.inner.commit()
    }
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        self.log.borrow_mut().push(call_line("ROLLBACK", &[]));
        self.inner.rollback()
    }
}

impl Driver for Rec<'_> {
    fn dialect(&self) -> &'static str {
        self.inner.dialect()
    }
    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        Box::new(RecStmt { log: &self.log, sql: sql.to_string(), inner: self.inner.prepare(sql) })
    }
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        let inner = self.inner.begin_tx()?;
        self.log.borrow_mut().push(call_line("BEGIN", &[]));
        Ok(Box::new(RecTx { log: &self.log, inner }))
    }
    // BEGIN は呼び出し側（seam）が run で出すので、ここでは記録しない。
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        let inner = self.inner.acquire_tx()?;
        Ok(Box::new(RecTx { log: &self.log, inner }))
    }
}

// ── 手書き: 準備済みの文を使い回し、行を型付きの struct に直接受ける ─────────────────────────────────
type R<T> = Result<T, String>;
type Prep<'a> = RefCell<Box<dyn PreparedStatement + 'a>>;
type Cells = std::vec::IntoIter<(Cow<'static, str>, WireValue)>;

fn fail(e: SqlFailure) -> String {
    e.message
}

fn row(v: WireValue) -> R<Cells> {
    match v {
        WireValue::Row(r) => Ok(r.entries.into_iter()),
        _ => Err("want row".into()),
    }
}

fn cell(c: &mut Cells) -> R<WireValue> {
    c.next().map(|e| e.1).ok_or_else(|| "missing column".to_string())
}

fn req_i64(v: WireValue) -> R<i64> {
    match v {
        WireValue::Int(n) => Ok(n),
        _ => Err("want int".into()),
    }
}

fn opt_i64(v: WireValue) -> R<Option<i64>> {
    match v {
        WireValue::Int(n) => Ok(Some(n)),
        WireValue::Null => Ok(None),
        _ => Err("want int".into()),
    }
}

fn opt_str(v: WireValue) -> R<Option<String>> {
    match v {
        WireValue::Str(s) => Ok(Some(s.into_owned())),
        WireValue::Null => Ok(None),
        _ => Err("want string".into()),
    }
}

fn json_ids(ids: &[i64]) -> String {
    let mut s = String::with_capacity(ids.len() * 6 + 2);
    s.push('[');
    for (i, id) in ids.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        let _ = write!(s, "{id}");
    }
    s.push(']');
    s
}

fn json_pairs(ps: &[(i64, i64)]) -> String {
    let mut s = String::with_capacity(ps.len() * 10 + 2);
    s.push('[');
    for (i, (a, b)) in ps.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        let _ = write!(s, "[{a},{b}]");
    }
    s.push(']');
    s
}

fn json_str(s: &mut String, v: &str) {
    s.push('"');
    for c in v.chars() {
        match c {
            '"' => s.push_str("\\\""),
            '\\' => s.push_str("\\\\"),
            '\n' => s.push_str("\\n"),
            '\r' => s.push_str("\\r"),
            '\t' => s.push_str("\\t"),
            '\u{8}' => s.push_str("\\b"),
            '\u{c}' => s.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                let _ = write!(s, "\\u{:04x}", c as u32);
            }
            c => s.push(c),
        }
    }
    s.push('"');
}

struct Hand<'a> {
    d: &'a dyn Driver,
    users: Prep<'a>,
    unique: Prep<'a>,
    posts: Prep<'a>,
    comments: Prep<'a>,
    tusers: Prep<'a>,
    tposts: Prep<'a>,
    tcomments: Prep<'a>,
    create: Prep<'a>,
    many: Prep<'a>,
}

impl<'a> Hand<'a> {
    fn new(d: &'a dyn Driver) -> Self {
        let p = |q: &str| RefCell::new(d.prepare(q));
        Hand {
            d,
            users: p(Q_USERS),
            unique: p(Q_UNIQUE),
            posts: p(Q_POSTS),
            comments: p(Q_COMMENTS),
            tusers: p(Q_TUSERS),
            tposts: p(Q_TPOSTS),
            tcomments: p(Q_TCOMMENTS),
            create: p(Q_CREATE),
            many: p(Q_MANY),
        }
    }

    fn user_rows(&self, st: &Prep<'a>, params: &[Value]) -> R<Vec<g::UserRow>> {
        let rows = st.borrow_mut().all(params).map_err(fail)?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let mut c = row(r)?;
            let id = req_i64(cell(&mut c)?)?;
            let email = opt_str(cell(&mut c)?)?;
            let name = opt_str(cell(&mut c)?)?;
            out.push(g::UserRow { email, id, name });
        }
        Ok(out)
    }

    fn find_all(&self) -> R<Vec<g::UserRow>> {
        self.user_rows(&self.users, &[])
    }

    fn find_unique(&self, email: String) -> R<Vec<g::UserRow>> {
        self.user_rows(&self.unique, &[Value::Str(email)])
    }

    fn nested_find_all(&self) -> R<Vec<g::UserWithPosts>> {
        let rows = self.users.borrow_mut().all(&[]).map_err(fail)?;
        let mut out: Vec<g::UserWithPosts> = Vec::with_capacity(rows.len());
        let mut at: HashMap<i64, usize> = HashMap::with_capacity(rows.len());
        let mut ids: Vec<i64> = Vec::with_capacity(rows.len());
        for r in rows {
            let mut c = row(r)?;
            let id = req_i64(cell(&mut c)?)?;
            let email = opt_str(cell(&mut c)?)?;
            let name = opt_str(cell(&mut c)?)?;
            at.insert(id, out.len());
            ids.push(id);
            out.push(g::UserWithPosts { email, id, name, posts: Vec::new() });
        }
        let posts = self.posts.borrow_mut().all(&[Value::Str(json_ids(&ids))]).map_err(fail)?;
        for r in posts {
            let mut c = row(r)?;
            let id = req_i64(cell(&mut c)?)?;
            let title = opt_str(cell(&mut c)?)?;
            let author_id = opt_i64(cell(&mut c)?)?;
            if let Some(i) = author_id.and_then(|a| at.get(&a)) {
                out[*i].posts.push(g::PostRow { author_id, id, title });
            }
        }
        Ok(out)
    }

    fn nested_relations(&self) -> R<Vec<g::UserWithPostsAndComments>> {
        let rows = self.users.borrow_mut().all(&[]).map_err(fail)?;
        let mut out: Vec<g::UserWithPostsAndComments> = Vec::with_capacity(rows.len());
        let mut at: HashMap<i64, usize> = HashMap::with_capacity(rows.len());
        let mut ids: Vec<i64> = Vec::with_capacity(rows.len());
        for r in rows {
            let mut c = row(r)?;
            let id = req_i64(cell(&mut c)?)?;
            let email = opt_str(cell(&mut c)?)?;
            let name = opt_str(cell(&mut c)?)?;
            at.insert(id, out.len());
            ids.push(id);
            out.push(g::UserWithPostsAndComments { email, id, name, posts: Vec::new() });
        }
        let posts = self.posts.borrow_mut().all(&[Value::Str(json_ids(&ids))]).map_err(fail)?;
        let mut pat: HashMap<i64, (usize, usize)> = HashMap::with_capacity(posts.len());
        let mut pids: Vec<i64> = Vec::with_capacity(posts.len());
        for r in posts {
            let mut c = row(r)?;
            let id = req_i64(cell(&mut c)?)?;
            let title = opt_str(cell(&mut c)?)?;
            let author_id = opt_i64(cell(&mut c)?)?;
            pids.push(id);
            if let Some(i) = author_id.and_then(|a| at.get(&a)).copied() {
                pat.insert(id, (i, out[i].posts.len()));
                out[i].posts.push(g::PostWithComments { author_id, comments: Vec::new(), id, title });
            }
        }
        let comments = self.comments.borrow_mut().all(&[Value::Str(json_ids(&pids))]).map_err(fail)?;
        for r in comments {
            let mut c = row(r)?;
            let id = opt_i64(cell(&mut c)?)?;
            let body = opt_str(cell(&mut c)?)?;
            let post_id = opt_i64(cell(&mut c)?)?;
            if let Some((u, p)) = post_id.and_then(|k| pat.get(&k)).copied() {
                out[u].posts[p].comments.push(g::CommentRow { body, id, post_id });
            }
        }
        Ok(out)
    }

    fn composite_relations(&self) -> R<Vec<g::TenantUserWithPosts>> {
        let rows = self.tusers.borrow_mut().all(&[]).map_err(fail)?;
        let mut out: Vec<g::TenantUserWithPosts> = Vec::with_capacity(rows.len());
        let mut at: HashMap<(i64, i64), usize> = HashMap::with_capacity(rows.len());
        let mut keys: Vec<(i64, i64)> = Vec::with_capacity(rows.len());
        for r in rows {
            let mut c = row(r)?;
            let tenant_id = opt_i64(cell(&mut c)?)?;
            let user_id = opt_i64(cell(&mut c)?)?;
            let name = opt_str(cell(&mut c)?)?;
            if let (Some(t), Some(u)) = (tenant_id, user_id) {
                if let std::collections::hash_map::Entry::Vacant(e) = at.entry((t, u)) {
                    e.insert(out.len());
                    keys.push((t, u));
                }
            }
            out.push(g::TenantUserWithPosts { name, posts: Vec::new(), tenant_id, user_id });
        }
        let posts = self.tposts.borrow_mut().all(&[Value::Str(json_pairs(&keys))]).map_err(fail)?;
        let mut pat: HashMap<(i64, i64), (usize, usize)> = HashMap::with_capacity(posts.len());
        let mut pkeys: Vec<(i64, i64)> = Vec::with_capacity(posts.len());
        for r in posts {
            let mut c = row(r)?;
            let tenant_id = opt_i64(cell(&mut c)?)?;
            let post_id = opt_i64(cell(&mut c)?)?;
            let user_id = opt_i64(cell(&mut c)?)?;
            let title = opt_str(cell(&mut c)?)?;
            let (Some(t), Some(u)) = (tenant_id, user_id) else { continue };
            let Some(&i) = at.get(&(t, u)) else { continue };
            if let Some(pid) = post_id {
                if let std::collections::hash_map::Entry::Vacant(e) = pat.entry((t, pid)) {
                    e.insert((i, out[i].posts.len()));
                    pkeys.push((t, pid));
                }
            }
            out[i].posts.push(g::TenantPostWithComments {
                comments: Vec::new(),
                post_id,
                tenant_id,
                title,
                user_id,
            });
        }
        let comments = self.tcomments.borrow_mut().all(&[Value::Str(json_pairs(&pkeys))]).map_err(fail)?;
        for r in comments {
            let mut c = row(r)?;
            let tenant_id = opt_i64(cell(&mut c)?)?;
            let comment_id = opt_i64(cell(&mut c)?)?;
            let post_id = opt_i64(cell(&mut c)?)?;
            let body = opt_str(cell(&mut c)?)?;
            if let (Some(t), Some(p)) = (tenant_id, post_id) {
                if let Some(&(u, k)) = pat.get(&(t, p)) {
                    out[u].posts[k].comments.push(g::TenantCommentRow {
                        body,
                        comment_id,
                        post_id,
                        tenant_id,
                    });
                }
            }
        }
        Ok(out)
    }

    fn summary(info: RunInfo) -> Vec<g::WriteSummary> {
        vec![g::WriteSummary { changes: info.changes, lastInsertRowid: info.last_insert_rowid }]
    }

    fn create(&self, email: String, name: String) -> R<Vec<g::WriteSummary>> {
        let info = self.create.borrow_mut().run(&[Value::Str(email), Value::Str(name)]).map_err(fail)?;
        Ok(Self::summary(info))
    }

    fn create_many(&self, rows: Vec<g::NewUser>) -> R<Vec<g::WriteSummary>> {
        let mut s = String::with_capacity(rows.len() * 48 + 2);
        s.push('[');
        for (i, r) in rows.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            s.push_str("{\"email\":");
            json_str(&mut s, &r.email);
            s.push_str(",\"name\":");
            json_str(&mut s, &r.name);
            s.push('}');
        }
        s.push(']');
        let info = self.many.borrow_mut().run(&[Value::Str(s)]).map_err(fail)?;
        Ok(Self::summary(info))
    }

    fn nested_create(&self, email: String, name: String, title: String) -> R<Vec<Vec<g::WriteSummary>>> {
        let mut tx = self.d.begin_tx().map_err(fail)?;
        let body = (|| -> R<Vec<Vec<g::WriteSummary>>> {
            let mut rows = tx
                .execute(Q_CREATE_RET, &[Value::Str(email), Value::Str(name)])
                .map_err(fail)?;
            // INSERT ... RETURNING id は 1 行を返す。
            let (Some(first), true) = (rows.pop(), rows.is_empty()) else {
                return Err("RETURNING id: want exactly one row".into());
            };
            let id = req_i64(cell(&mut row(first)?)?)?;
            let info = tx.run(Q_POST_INS, &[Value::Int(id), Value::Str(title)]).map_err(fail)?;
            Ok(vec![Self::summary(info)])
        })();
        match body {
            Ok(v) => {
                tx.commit().map_err(fail)?;
                Ok(v)
            }
            Err(e) => {
                let _ = tx.rollback();
                Err(e)
            }
        }
    }
}

// ── ケースと入出力 ───────────────────────────────────────────────────────────────────────────────────
const CASES: [&str; 8] = [
    "findAll",
    "findUnique",
    "nestedFindAll",
    "nestedRelations",
    "compositeRelations",
    "create",
    "createMany",
    "nestedCreate",
];

fn per_case(case: &str) -> usize {
    match case {
        "findAll" => 2000,
        "findUnique" => 10000,
        "nestedFindAll" => 300,
        "nestedRelations" => 30,
        "compositeRelations" => 30,
        "create" => 10000,
        "createMany" => 3000,
        "nestedCreate" => 3000,
        other => panic!("unknown case {other}"),
    }
}

struct Arg {
    email: String,
    many: Vec<g::NewUser>,
}

fn fresh_many(base: &str) -> Vec<g::NewUser> {
    (0..10)
        .map(|i| g::NewUser { email: format!("{base}{i}"), name: format!("Many {i}") })
        .collect()
}

fn fresh_args(seq: &mut u64, n: usize) -> Vec<Arg> {
    (0..n)
        .map(|_| {
            *seq += 1;
            let email = format!("split{seq}@x.test");
            let many = fresh_many(&email);
            Arg { email, many }
        })
        .collect()
}

enum Out {
    Users(Vec<g::UserRow>),
    Nested(Vec<g::UserWithPosts>),
    Relations(Vec<g::UserWithPostsAndComments>),
    Composite(Vec<g::TenantUserWithPosts>),
    Writes(Vec<g::WriteSummary>),
    NestedWrites(Vec<Vec<g::WriteSummary>>),
}

fn dump_writes(v: &[g::WriteSummary]) -> String {
    v.iter().map(|w| format!("{}/{}", w.changes, w.lastInsertRowid)).collect::<Vec<_>>().join(";")
}

fn dump(o: &Out) -> String {
    match o {
        Out::Users(v) => v.iter().map(|r| format!("{}|{:?}|{:?}", r.id, r.email, r.name)).collect::<Vec<_>>().join("\n"),
        Out::Nested(v) => v
            .iter()
            .map(|u| {
                let ps: Vec<String> = u.posts.iter().map(|p| format!("{}|{:?}|{:?}", p.id, p.title, p.author_id)).collect();
                format!("{}|{:?}|{:?}[{}]", u.id, u.email, u.name, ps.join(";"))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Out::Relations(v) => v
            .iter()
            .map(|u| {
                let ps: Vec<String> = u
                    .posts
                    .iter()
                    .map(|p| {
                        let cs: Vec<String> =
                            p.comments.iter().map(|c| format!("{:?}|{:?}|{:?}", c.id, c.body, c.post_id)).collect();
                        format!("{}|{:?}|{:?}[{}]", p.id, p.title, p.author_id, cs.join(","))
                    })
                    .collect();
                format!("{}|{:?}|{:?}[{}]", u.id, u.email, u.name, ps.join(";"))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Out::Composite(v) => v
            .iter()
            .map(|u| {
                let ps: Vec<String> = u
                    .posts
                    .iter()
                    .map(|p| {
                        let cs: Vec<String> = p
                            .comments
                            .iter()
                            .map(|c| format!("{:?}|{:?}|{:?}|{:?}", c.tenant_id, c.comment_id, c.post_id, c.body))
                            .collect();
                        format!("{:?}|{:?}|{:?}|{:?}[{}]", p.tenant_id, p.post_id, p.user_id, p.title, cs.join(","))
                    })
                    .collect();
                format!("{:?}|{:?}|{:?}[{}]", u.tenant_id, u.user_id, u.name, ps.join(";"))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Out::Writes(v) => dump_writes(v),
        Out::NestedWrites(v) => v.iter().map(|w| dump_writes(w)).collect::<Vec<_>>().join("|"),
    }
}

type Op<'a> = Box<dyn Fn(Arg) -> Out + 'a>;

// native: 生成関数を直接呼ぶ（要求ごとの文脈は with_ambient_context で束縛済みであること）。
fn native_op<'a>(case: &str, ctx: &'a ExecutionContext) -> Op<'a> {
    match case {
        "findAll" => Box::new(|_| Out::Users(g::findAll().unwrap())),
        "findUnique" => Box::new(|_| Out::Users(g::findUnique("user1@example.com".to_string()).unwrap())),
        "nestedFindAll" => Box::new(|_| Out::Nested(g::nestedFindAll().unwrap())),
        "nestedRelations" => Box::new(|_| Out::Relations(g::nestedRelations().unwrap())),
        "compositeRelations" => Box::new(|_| Out::Composite(g::compositeRelations().unwrap())),
        "create" => Box::new(|a| Out::Writes(g::create(a.email, "New User".to_string()).unwrap())),
        "createMany" => Box::new(|a| Out::Writes(g::createMany(a.many).unwrap())),
        "nestedCreate" => Box::new(move |a| {
            Out::NestedWrites(
                with_ambient_transaction(ctx, || {
                    g::nestedCreate(a.email, "New User".to_string(), "Title".to_string())
                })
                .unwrap(),
            )
        }),
        other => panic!("unknown case {other}"),
    }
}

fn hand_op<'a, 'b>(case: &str, h: &'b Hand<'a>) -> Op<'b> {
    match case {
        "findAll" => Box::new(|_| Out::Users(h.find_all().unwrap())),
        "findUnique" => Box::new(|_| Out::Users(h.find_unique("user1@example.com".to_string()).unwrap())),
        "nestedFindAll" => Box::new(|_| Out::Nested(h.nested_find_all().unwrap())),
        "nestedRelations" => Box::new(|_| Out::Relations(h.nested_relations().unwrap())),
        "compositeRelations" => Box::new(|_| Out::Composite(h.composite_relations().unwrap())),
        "create" => Box::new(|a| Out::Writes(h.create(a.email, "New User".to_string()).unwrap())),
        "createMany" => Box::new(|a| Out::Writes(h.create_many(a.many).unwrap())),
        "nestedCreate" => Box::new(|a| {
            Out::NestedWrites(h.nested_create(a.email, "New User".to_string(), "Title".to_string()).unwrap())
        }),
        other => panic!("unknown case {other}"),
    }
}

// ── 起動時の検証: 文・引数・結果（と tx の BEGIN / COMMIT）が native と hand で一致する ────────────────
fn verify(driver: &dyn Driver, reset: &dyn Fn()) {
    let rec = Rec { inner: driver, log: RefCell::new(Vec::new()) };
    let ctx = for_driver(&rec);
    let hand = Hand::new(&rec);
    let mk = || Arg { email: "verify@x.test".to_string(), many: fresh_many("verify@x.test") };
    for case in CASES {
        reset();
        rec.log.borrow_mut().clear();
        let nout = with_ambient_context(&ctx, || native_op(case, &ctx)(mk()));
        let nlog = std::mem::take(&mut *rec.log.borrow_mut());
        reset();
        let hout = hand_op(case, &hand)(mk());
        let hlog = std::mem::take(&mut *rec.log.borrow_mut());
        // 文と引数。差があれば、どちらが何を出したかを示して止める。
        assert_eq!(nlog, hlog, "{case}: native と hand で、文・引数・BEGIN/COMMIT が違う");
        let (nd, hd) = (dump(&nout), dump(&hout));
        assert!(nd == hd, "{case}: 結果が違う\nnative {:.300}\nhand   {:.300}", nd, hd);
        assert!(!nlog.is_empty(), "{case}: 文が 1 つも出ていない");
        eprintln!(
            "verify {case}: ok（文 {} 本, 結果 {} バイト）",
            nlog.len(),
            nd.len()
        );
    }
}

// ── raw: rusqlite を直接使う手書き（行を WireValue に包む費用も runtime の側に数えるための比較相手。層 sqlite だけ）──
struct Raw {
    c: rusqlite::Connection,
}

type Q<T> = Result<T, rusqlite::Error>;

impl Raw {
    fn new(setup: &Fixture) -> Raw {
        let c = rusqlite::Connection::open_in_memory().expect("open");
        c.execute_batch(&setup.schema.join(";\n")).expect("schema");
        c.set_prepared_statement_cache_capacity(64);
        Raw { c }
    }

    fn reset(&self, setup: &Fixture) {
        for s in setup.delete.iter().chain(setup.insert.iter()) {
            self.c.execute(s, []).expect("seed");
        }
        self.c.execute("DELETE FROM sqlite_sequence", []).expect("sequence");
    }

    fn users(&self, q: &str, p: impl rusqlite::Params) -> Q<Vec<g::UserRow>> {
        let mut st = self.c.prepare_cached(q)?;
        let rows = st.query_map(p, |r| Ok(g::UserRow { id: r.get(0)?, email: r.get(1)?, name: r.get(2)? }))?;
        rows.collect()
    }

    fn nested_find_all(&self) -> Q<Vec<g::UserWithPosts>> {
        let mut st = self.c.prepare_cached(Q_USERS)?;
        let mut rows = st.query([])?;
        let (mut out, mut at, mut ids) = (Vec::new(), HashMap::new(), Vec::new());
        while let Some(r) = rows.next()? {
            let id: i64 = r.get(0)?;
            at.insert(id, out.len());
            ids.push(id);
            out.push(g::UserWithPosts { id, email: r.get(1)?, name: r.get(2)?, posts: Vec::new() });
        }
        let mut st = self.c.prepare_cached(Q_POSTS)?;
        let mut rows = st.query([json_ids(&ids)])?;
        while let Some(r) = rows.next()? {
            let author_id: Option<i64> = r.get(2)?;
            if let Some(i) = author_id.and_then(|a| at.get(&a)) {
                out[*i].posts.push(g::PostRow { id: r.get(0)?, title: r.get(1)?, author_id });
            }
        }
        Ok(out)
    }

    fn nested_relations(&self) -> Q<Vec<g::UserWithPostsAndComments>> {
        let mut st = self.c.prepare_cached(Q_USERS)?;
        let mut rows = st.query([])?;
        let (mut out, mut at, mut ids) = (Vec::new(), HashMap::new(), Vec::new());
        while let Some(r) = rows.next()? {
            let id: i64 = r.get(0)?;
            at.insert(id, out.len());
            ids.push(id);
            out.push(g::UserWithPostsAndComments { id, email: r.get(1)?, name: r.get(2)?, posts: Vec::new() });
        }
        let mut st = self.c.prepare_cached(Q_POSTS)?;
        let mut rows = st.query([json_ids(&ids)])?;
        let (mut pat, mut pids) = (HashMap::new(), Vec::new());
        while let Some(r) = rows.next()? {
            let id: i64 = r.get(0)?;
            let author_id: Option<i64> = r.get(2)?;
            pids.push(id);
            if let Some(i) = author_id.and_then(|a| at.get(&a)).copied() {
                pat.insert(id, (i, out[i].posts.len()));
                out[i].posts.push(g::PostWithComments { id, title: r.get(1)?, author_id, comments: Vec::new() });
            }
        }
        let mut st = self.c.prepare_cached(Q_COMMENTS)?;
        let mut rows = st.query([json_ids(&pids)])?;
        while let Some(r) = rows.next()? {
            let post_id: Option<i64> = r.get(2)?;
            if let Some((u, p)) = post_id.and_then(|k| pat.get(&k)).copied() {
                out[u].posts[p].comments.push(g::CommentRow { id: r.get(0)?, body: r.get(1)?, post_id });
            }
        }
        Ok(out)
    }

    fn create(&self, email: &str, name: &str) -> Q<Vec<g::WriteSummary>> {
        let mut st = self.c.prepare_cached(Q_CREATE)?;
        let n = st.execute([email, name])?;
        Ok(vec![g::WriteSummary { changes: n as i64, lastInsertRowid: self.c.last_insert_rowid() }])
    }
}

fn raw_op<'a>(case: &str, w: &'a Raw) -> Option<Op<'a>> {
    Some(match case {
        "findAll" => Box::new(|_| Out::Users(w.users(Q_USERS, []).unwrap())),
        "findUnique" => Box::new(|_| Out::Users(w.users(Q_UNIQUE, ["user1@example.com"]).unwrap())),
        "nestedFindAll" => Box::new(|_| Out::Nested(w.nested_find_all().unwrap())),
        "nestedRelations" => Box::new(|_| Out::Relations(w.nested_relations().unwrap())),
        "create" => Box::new(|a| Out::Writes(w.create(&a.email, "New User").unwrap())),
        _ => return None,
    })
}

// ── 計測 ─────────────────────────────────────────────────────────────────────────────────────────────
fn timed(seq: &mut u64, n: usize, op: &Op) -> [f64; 4] {
    // 引数は計測の前に作る。timed 区間には op の呼び出しだけを置く。
    let args = fresh_args(seq, n);
    let (a0, b0) = (ALLOCS.load(Relaxed), BYTES.load(Relaxed));
    let c0 = cpu_ns();
    let t0 = Instant::now();
    for a in args {
        black_box(op(a));
    }
    let wall = t0.elapsed().as_nanos() as f64;
    let cpu = (cpu_ns() - c0) as f64;
    let (a1, b1) = (ALLOCS.load(Relaxed), BYTES.load(Relaxed));
    let d = n as f64;
    [wall / d, cpu / d, (a1 - a0) as f64 / d, (b1 - b0) as f64 / d]
}

fn env_or<T: std::str::FromStr>(k: &str, def: T) -> T {
    std::env::var(k).ok().and_then(|s| s.parse().ok()).unwrap_or(def)
}

// fixture（schema / delete / insert）は、既存の seed SSoT `benchmark/crosslang/.setup/sqlite.json` から読む。
// `orm_bench_common::load_setup` は `ops`（`lm_orm_native sql` が書き足す文の一覧）を必須にするが、split は
// それを使わないので、必要な 3 つの配列だけを読む（`ops` が無い setup でも動く）。
struct Fixture {
    schema: Vec<String>,
    delete: Vec<String>,
    insert: Vec<String>,
}

fn load_fixture() -> Fixture {
    let path = format!("{}/../../benchmark/crosslang/.setup/sqlite.json", env!("CARGO_MANIFEST_DIR"));
    let txt = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read seed SSoT {path}: {e}"));
    let v: serde_json::Value = serde_json::from_str(&txt).unwrap_or_else(|e| panic!("parse {path}: {e}"));
    let arr = |k: &str| -> Vec<String> {
        v[k].as_array()
            .unwrap_or_else(|| panic!("{path}: `{k}` not an array"))
            .iter()
            .map(|s| s.as_str().expect("statement is a string").to_string())
            .collect()
    };
    Fixture { schema: arr("schema"), delete: arr("delete"), insert: arr("insert") }
}

fn seed(d: &dyn Driver, setup: &Fixture) {
    for s in setup.delete.iter().chain(setup.insert.iter()) {
        d.prepare(s)
            .run(&[])
            .unwrap_or_else(|e| panic!("seed `{s}`: {}", e.message));
    }
}

fn measure(layer: &str, driver: &dyn Driver, reset: &dyn Fn(), raw: Option<(&Raw, &Fixture)>, rounds: usize, scale: f64) {
    verify(driver, reset);
    let ctx = for_driver(driver);
    let hand = Hand::new(driver);
    let mut seq: u64 = 0;
    println!("lib,lang,layer,case,surface,round,wall_ns,cpu_ns,allocs,bytes");
    with_ambient_context(&ctx, || {
        for case in CASES {
            reset();
            let mut base = per_case(case);
            if layer == "sqlite" && base > 1000 {
                base = 1000;
            }
            let n = ((base as f64 * scale).round() as usize).max(1);
            let mut ops: Vec<(&str, Op)> = vec![("native", native_op(case, &ctx)), ("hand", hand_op(case, &hand))];
            if let Some((w, setup)) = raw {
                w.reset(setup);
                if let Some(op) = raw_op(case, w) {
                    let arg = || Arg { email: "raw-verify@x.test".to_string(), many: Vec::new() };
                    assert!(dump(&op(arg())) == dump(&ops[1].1(arg())), "{case}: raw の結果が違う");
                    ops.push(("raw", op));
                }
            }
            for (_, op) in &ops {
                timed(&mut seq, (n / 4).max(5), op);
            }
            for r in 0..rounds {
                for k in 0..ops.len() {
                    let (name, op) = &ops[(k + r) % ops.len()];
                    let s = timed(&mut seq, n, op);
                    println!("litedbmodel,rust,{layer},{case},{name},{r},{:.1},{:.1},{:.2},{:.1}", s[0], s[1], s[2], s[3]);
                }
            }
        }
    });
}

fn main() {
    let layer = std::env::var("SPLIT_LAYER").unwrap_or_default();
    let rounds: usize = env_or("SPLIT_ROUNDS", 10);
    let scale: f64 = env_or("SPLIT_SCALE", 1.0);
    assert_eq!(gen::TARGET, "sqlite", "split は生成物の sqlite 版だけを測る（既定の feature でビルドする）");
    match layer.as_str() {
        "runtime" => {
            let db = StubDb::new();
            measure("runtime", &db, &|| {}, None, rounds, scale);
        }
        "sqlite" => {
            let setup = load_fixture();
            let d = SqliteDriver::in_memory(&setup.schema).expect("open in-memory sqlite");
            // AUTOINCREMENT の採番は DELETE では戻らない。native と hand に同じ id を振るため、採番表も戻す。
            let reset = || {
                d.prepare("DELETE FROM sqlite_sequence")
                    .run(&[])
                    .unwrap_or_else(|e| panic!("reset sqlite_sequence: {}", e.message));
                seed(&d, &setup);
            };
            measure("sqlite", &d, &reset, Some((&Raw::new(&setup), &setup)), rounds, scale);
        }
        other => {
            eprintln!("SPLIT_LAYER=runtime|sqlite を指定する（指定: {other:?}）");
            std::process::exit(2);
        }
    }
}
