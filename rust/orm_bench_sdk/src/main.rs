//! SDK-baseline ORM-bench cell (#129) — the raw-driver comparison cell for the collector's `sdk` vs
//! native latency comparison. It runs the 19 ORM ops over the shared benchmark seed
//! (the ONE seed SSoT `benchmark/crosslang/.setup/<dialect>.json`, emitted from orm-domain.ts — the
//! SAME fixture the native twin loads), with the SAME CLI, CSV schema, op list/order, per-iteration
//! unique-key strategy, warmup/reps defaults, and re-seed-before-each-op behaviour — but it does NOT go
//! through litedbmodel: every op is hand-written SQL issued straight at the plain driver (rusqlite for
//! sqlite; the `postgres` / `mysql` crates behind `livedb`). The CSV cell label is `sdk`.
//!
//! Relations are N+1-avoided by hand: one parent read + one batched child read per level (batched via an
//! `IN (…)` over the collected parent keys), grouped in memory. Batch writes are a single multi-row
//! statement. The `safety` mode proves those query counts (2 / 2 / 3 / 3 / 1 / 1) via a per-statement
//! counter incremented in the one exec seam (`Db`).
//!
//! Usage: `orm_bench_sdk <dialect> [reps=300] [warmup=30]` or `orm_bench_sdk safety <dialect>`.
//! `<dialect>` is sqlite | postgres | mysql; postgres/mysql need `--features livedb` and take their
//! connection from the TEST_* environment (orm_bench_common), never from a second argv knob.

use orm_bench_common::{
    digest, load_setup as load_setup_at, rows, written_digest, Recovery, Setup,
};
// @implements BENCH-1
#[cfg(feature = "livedb")]
use orm_bench_common::{mysql_url, postgres_conn};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use std::time::Instant;

/// A failure of the driver, or of a value it gives, is what a call gives.
// @implements BENCH-1
type Outcome<T> = Result<T, Box<dyn std::error::Error>>;

// ── per-statement query counter (safety proof) — every prepared statement the crate issues bumps this
//    in the ONE exec seam below, so the N+1 proof is measured, not asserted. ─────────────────────────
// @implements BENCH-1
static QUERY_COUNT: AtomicUsize = AtomicUsize::new(0);
// ── per-row counter (#170) — bumped in the SAME seam, once per read, by the rows that seam returned.
//    It is the report's per-row denominator AND the proof this hand-written baseline moved the SAME rows
//    the native cell did: a baseline that quietly fetched fewer would post a flattering ratio.
// @implements BENCH-1
static ROW_COUNT: AtomicUsize = AtomicUsize::new(0);

// @implements BENCH-1
#[derive(Clone, Copy, PartialEq)]
enum Dialect {
    Sqlite,
    // Pg/Mysql are only constructed by the `livedb`-gated drivers; live there, not dead.
    #[cfg_attr(not(feature = "livedb"), allow(dead_code))]
    Pg,
    #[cfg_attr(not(feature = "livedb"), allow(dead_code))]
    Mysql,
}

/// A bind parameter, dialect-agnostic; each driver lowers it to its own param type in the exec seam.
///
/// The two array variants below are PostgreSQL-only: `pg_params` is the sole reader of their
/// payloads, and it is `livedb`-gated, so a SQLite-only build has no code that can read them. Each is
/// scoped with `cfg_attr(not(livedb))` — the same form `Dialect::Pg`/`Mysql` use above — rather than a
/// blanket allow on the enum, so a payload that goes genuinely unread still warns in the `livedb` build.
// @implements BENCH-1
#[derive(Clone)]
enum P {
    I(i64),
    S(String),
    /// An ARRAY param the statement casts (`?::int[]` / `?::text[]`) — the key columns of PostgreSQL's relation
    /// reads and its batch `UNNEST` form. rust's `postgres` crate maps types strictly, so this must be
    /// bound as a real array rather than as the array literal PDO / psycopg get away with sending as text.
    /// The other two drivers never see it: their statements take a JSON param instead.
    #[cfg_attr(not(feature = "livedb"), allow(dead_code))]
    Ints(Vec<i64>),
    #[cfg_attr(not(feature = "livedb"), allow(dead_code))]
    Strs(Vec<String>),
}

/// One row of a driver. A column is read straight into the type of its field, as one writes it over that driver.
// @implements BENCH-1
trait Row {
    // @implements BENCH-1
    fn int(&mut self, i: usize) -> Outcome<Option<i64>>;
    // @implements BENCH-1
    fn text(&mut self, i: usize) -> Outcome<Option<String>>;
    /// A time, as its text.
    // @implements BENCH-1
    fn time(&mut self, i: usize) -> Outcome<Option<String>>;
    /// A column that holds no null.
    // @implements BENCH-1
    fn key(&mut self, i: usize) -> Outcome<i64> {
        self.int(i)?
            .ok_or_else(|| format!("column {i}: the key is null").into())
    }
}

/// A class made of the columns of a row, in the order the statement names them.
// @implements BENCH-1
trait FromRow {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self>
    where
        Self: Sized;
}

/// A line of what a write left.
// @implements BENCH-1
struct Line(String);
// @implements BENCH-1
impl FromRow for Line {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(Line(r.text(0)?.ok_or("a line is null")?))
    }
}

/// The key a write gives back.
// @implements BENCH-1
struct Id(i64);
// @implements BENCH-1
impl FromRow for Id {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(Id(r.key(0)?))
    }
}

// ── the ONE exec seam. All DB access in this crate rides these three methods, so the query counter and
//    the per-driver param/decode lowering each live in exactly one place per driver. ─────────────────
// @implements BENCH-1
trait Db {
    // @implements BENCH-1
    fn dialect(&self) -> Dialect;
    /// The ONE counted read seam: every SELECT rides it, so the statement and row counters each live in
    /// exactly one place. A driver supplies only its own fetch ([`Db::fetch`]).
    // @implements BENCH-1
    fn query<T: FromRow>(&mut self, sql: &str, params: &[P]) -> Outcome<Vec<T>> {
        QUERY_COUNT.fetch_add(1, Ordering::Relaxed);
        self.recover_rows(sql, params)
    }
    // @implements BENCH-1
    fn fetch<T: FromRow>(&mut self, sql: &str, params: &[P]) -> Outcome<Vec<T>>;
    /// The ONE counted write seam, the twin of [`Db::query`]. A driver supplies only its own run
    /// ([`Db::run`]).
    // @implements BENCH-1
    fn exec(&mut self, sql: &str, params: &[P]) -> Outcome<Option<i64>> {
        QUERY_COUNT.fetch_add(1, Ordering::Relaxed);
        self.run(sql, params)
    }
    // @implements BENCH-1
    fn run(&mut self, sql: &str, params: &[P]) -> Outcome<Option<i64>>;

    /// A write that hands back the id of the row it wrote — the ` RETURNING id` the authored native module
    /// declares for every id-chaining write (`benchmark/crosslang/behaviors.ts`). The baseline issues the
    /// SAME statement and reads the SAME row back, so the two surfaces do equal work.
    ///
    /// `recovery` is the artifact's entry for this statement: None wherever the database executes the
    /// RETURNING itself, and on MySQL — which cannot parse it — the write with the clause stripped plus the
    /// keyed SELECT that recovers the written rows, both from the library's own `buildMysqlReselect`
    /// (`benchmark/crosslang/derive-ops.ts`). It belongs to the SAME logical statement — the runtime's seam
    /// counts a MySQL RETURNING write as one (its recovery runs below the seam) while counting the row it
    /// recovers — so the rows are tallied and the statement count is not bumped a second time.
    // @implements BENCH-1
    fn write_returning_id(
        &mut self,
        sql: &str,
        params: &[P],
        recovery: Option<&Recovery>,
    ) -> Outcome<i64> {
        let Some(rec) = recovery else {
            return one(self.query::<Id>(sql, params)?);
        };
        let insert_id = self.exec(&rec.write_sql, params)?;
        if !rec.id_column.is_empty() {
            ROW_COUNT.fetch_add(1, Ordering::Relaxed);
            return insert_id.ok_or_else(|| "the write gave no insert id".into());
        }
        let bound: Vec<P> = rec.binds.iter().map(|i| params[*i].clone()).collect();
        one(self.recover_rows::<Id>(&rec.select_sql, &bound)?)
    }

    /// Fetch belonging to the logical statement just issued: rows tallied, statement count not bumped.
    // @implements BENCH-1
    fn recover_rows<T: FromRow>(&mut self, sql: &str, params: &[P]) -> Outcome<Vec<T>> {
        let out = self.fetch(sql, params)?;
        ROW_COUNT.fetch_add(out.len(), Ordering::Relaxed);
        Ok(out)
    }
}

/// The key of the row a write gives back.
// @implements BENCH-1
fn one(ids: Vec<Id>) -> Outcome<i64> {
    Ok(ids.first().ok_or("the write gave no row back")?.0)
}

// ── sqlite (rusqlite) ───────────────────────────────────────────────────────────────────────────────
// @implements BENCH-1
struct SqliteDb {
    conn: rusqlite::Connection,
}
// @implements BENCH-1
fn sqlite_value(p: &P) -> &dyn rusqlite::ToSql {
    match p {
        P::I(n) => n,
        P::S(s) => s,
        // sqlite/mysql statements bind a key set as ONE JSON *string* param, never as a pg array/json —
        // unreachable.
        P::Ints(_) | P::Strs(_) => unreachable!("sqlite takes no array param"),
    }
}
// @implements BENCH-1
struct SqliteRow<'r>(&'r rusqlite::Row<'r>);
// @implements BENCH-1
impl Row for SqliteRow<'_> {
    // @implements BENCH-1
    fn int(&mut self, i: usize) -> Outcome<Option<i64>> {
        Ok(self.0.get(i)?)
    }
    // @implements BENCH-1
    fn text(&mut self, i: usize) -> Outcome<Option<String>> {
        Ok(self.0.get(i)?)
    }
    // @implements BENCH-1
    fn time(&mut self, i: usize) -> Outcome<Option<String>> {
        self.text(i)
    }
}
// @implements BENCH-1
impl Db for SqliteDb {
    // @implements BENCH-1
    fn dialect(&self) -> Dialect {
        Dialect::Sqlite
    }
    // @implements BENCH-1
    fn fetch<T: FromRow>(&mut self, sql: &str, params: &[P]) -> Outcome<Vec<T>> {
        // prepare_cached reuses the compiled statement across iterations (rusqlite's built-in per-conn
        // statement cache) — the fair "competent raw-driver user" baseline, matching native's prepared
        // cache. re-preparing per call was the strawman asymmetry.
        let mut stmt = self.conn.prepare_cached(sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(params.iter().map(sqlite_value)))?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(T::of(&mut SqliteRow(row))?);
        }
        Ok(out)
    }
    // @implements BENCH-1
    fn run(&mut self, sql: &str, params: &[P]) -> Outcome<Option<i64>> {
        if params.is_empty() {
            self.conn.execute_batch(sql)?;
            return Ok(None);
        }
        self.conn
            .prepare_cached(sql)?
            .execute(rusqlite::params_from_iter(params.iter().map(sqlite_value)))?;
        Ok(Some(self.conn.last_insert_rowid()))
    }
}

// ── postgres ─────────────────────────────────────────────────────────────────────────────────────────
// @implements BENCH-1
#[cfg(feature = "livedb")]
struct PgDb {
    client: postgres::Client,
    // Per-SQL prepared-statement cache (postgres::Statement is a cheap Arc-backed handle) — reused across
    // iterations so the SDK, like native's prepare_cached, parses each SQL once. Keyed by SQL text.
    stmts: std::collections::HashMap<String, postgres::Statement>,
}
/// `?` → `$N`, quote-aware, left to right — the driver rendering PostgreSQL needs. The captured statement
/// carries the canonical `?` (the runtime applies this same rewrite as its final one-pass over the fixed
/// SQL; it cannot happen earlier, since a SKIP fragment changes the shape and so the numbering). A `?`
/// inside a string literal is left alone.
// @implements BENCH-1
#[cfg(feature = "livedb")]
fn to_dollar_placeholders(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len() + 8);
    let mut in_string = false;
    let mut n = 0;
    for ch in sql.chars() {
        match ch {
            '\'' => {
                in_string = !in_string;
                out.push(ch);
            }
            '?' if !in_string => {
                n += 1;
                out.push('$');
                out.push_str(&n.to_string());
            }
            _ => out.push(ch),
        }
    }
    out
}

// @implements BENCH-1
#[cfg(feature = "livedb")]
impl PgDb {
    // @implements BENCH-1
    fn prep(&mut self, sql: &str) -> Outcome<postgres::Statement> {
        if let Some(s) = self.stmts.get(sql) {
            return Ok(s.clone());
        }
        let rendered = to_dollar_placeholders(sql);
        let s = self.client.prepare(&rendered)?;
        self.stmts.insert(sql.to_string(), s.clone());
        Ok(s)
    }
}
/// An integer bind that fits whatever width the target column declares. rust-postgres matches a
/// parameter's Rust type against the column's OID exactly — `i32` is int4 ONLY — so binding an `i32`
/// against the fixture's `published SMALLINT` failed with "error serializing parameter 0". The fixture
/// mixes widths (`published` int2, ids int4), and the seam does not know a column's width at bind
/// time, so the ONE integer encoder narrows per the type PostgreSQL asks for.
// @implements BENCH-1
#[cfg(feature = "livedb")]
#[derive(Debug)]
struct PgInt(i64);

// @implements BENCH-1
#[cfg(feature = "livedb")]
impl postgres::types::ToSql for PgInt {
    // @implements BENCH-1
    fn to_sql(
        &self,
        ty: &postgres::types::Type,
        out: &mut bytes::BytesMut,
    ) -> Result<postgres::types::IsNull, Box<dyn std::error::Error + Sync + Send>> {
        match *ty {
            postgres::types::Type::INT2 => (self.0 as i16).to_sql(ty, out),
            postgres::types::Type::INT4 => (self.0 as i32).to_sql(ty, out),
            _ => self.0.to_sql(ty, out),
        }
    }

    // @implements BENCH-1
    fn accepts(ty: &postgres::types::Type) -> bool {
        matches!(
            *ty,
            postgres::types::Type::INT2 | postgres::types::Type::INT4 | postgres::types::Type::INT8
        )
    }

    postgres::types::to_sql_checked!();
}

// @implements BENCH-1
#[cfg(feature = "livedb")]
impl<'a> postgres::types::FromSql<'a> for PgInt {
    // @implements BENCH-1
    fn from_sql(
        ty: &postgres::types::Type,
        raw: &'a [u8],
    ) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(PgInt(match *ty {
            postgres::types::Type::INT2 => i16::from_sql(ty, raw)?.into(),
            postgres::types::Type::INT4 => i32::from_sql(ty, raw)?.into(),
            _ => i64::from_sql(ty, raw)?,
        }))
    }

    // @implements BENCH-1
    fn accepts(ty: &postgres::types::Type) -> bool {
        <PgInt as postgres::types::ToSql>::accepts(ty)
    }
}

// @implements BENCH-1
#[cfg(feature = "livedb")]
fn pg_params(params: &[P]) -> Vec<Box<dyn postgres::types::ToSql + Sync + '_>> {
    params
        .iter()
        .map(|p| match p {
            P::I(n) => Box::new(PgInt(*n)) as Box<dyn postgres::types::ToSql + Sync + '_>,
            P::S(s) => Box::new(s),
            P::Ints(v) => Box::new(v.iter().map(|n| PgInt(*n)).collect::<Vec<_>>()),
            P::Strs(v) => Box::new(v),
        })
        .collect()
}
// @implements BENCH-1
#[cfg(feature = "livedb")]
struct PgRow<'r>(&'r postgres::Row);
// @implements BENCH-1
#[cfg(feature = "livedb")]
impl Row for PgRow<'_> {
    // @implements BENCH-1
    fn int(&mut self, i: usize) -> Outcome<Option<i64>> {
        Ok(self.0.try_get::<_, Option<PgInt>>(i)?.map(|n| n.0))
    }
    // @implements BENCH-1
    fn text(&mut self, i: usize) -> Outcome<Option<String>> {
        Ok(self.0.try_get(i)?)
    }
    // @implements BENCH-1
    fn time(&mut self, i: usize) -> Outcome<Option<String>> {
        Ok(self
            .0
            .try_get::<_, Option<chrono::NaiveDateTime>>(i)?
            .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string()))
    }
}
// @implements BENCH-1
#[cfg(feature = "livedb")]
impl Db for PgDb {
    // @implements BENCH-1
    fn dialect(&self) -> Dialect {
        Dialect::Pg
    }
    // @implements BENCH-1
    fn fetch<T: FromRow>(&mut self, sql: &str, params: &[P]) -> Outcome<Vec<T>> {
        let boxed = pg_params(params);
        let refs: Vec<&(dyn postgres::types::ToSql + Sync)> =
            boxed.iter().map(|b| b.as_ref()).collect();
        let stmt = self.prep(sql)?;
        let rows = self.client.query(&stmt, &refs)?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(T::of(&mut PgRow(row))?);
        }
        Ok(out)
    }
    // @implements BENCH-1
    fn run(&mut self, sql: &str, params: &[P]) -> Outcome<Option<i64>> {
        if params.is_empty() {
            // BEGIN/COMMIT + param-free seed statements: run outside the extended protocol.
            self.client.batch_execute(sql)?;
            return Ok(None);
        }
        let boxed = pg_params(params);
        let refs: Vec<&(dyn postgres::types::ToSql + Sync)> =
            boxed.iter().map(|b| b.as_ref()).collect();
        let stmt = self.prep(sql)?;
        self.client.execute(&stmt, &refs)?;
        // No insert id: PostgreSQL has none, and never needs one — it executes RETURNING itself, so no
        // statement of its artifact carries a recovery.
        Ok(None)
    }
}

// ── mysql ────────────────────────────────────────────────────────────────────────────────────────────
// @implements BENCH-1
#[cfg(feature = "livedb")]
fn my_params(params: &[P]) -> Vec<mysql::Value> {
    params
        .iter()
        .map(|p| match p {
            P::I(n) => mysql::Value::Int(*n),
            P::S(s) => mysql::Value::Bytes(s.clone().into_bytes()),
            P::Ints(_) | P::Strs(_) => unreachable!("mysql takes no array param"),
        })
        .collect()
}
// @implements BENCH-1
#[cfg(feature = "livedb")]
struct MyRow(mysql::Row);
// @implements BENCH-1
#[cfg(feature = "livedb")]
impl Row for MyRow {
    // @implements BENCH-1
    fn int(&mut self, i: usize) -> Outcome<Option<i64>> {
        Ok(self.0.take_opt(i).ok_or("no such column")??)
    }
    // @implements BENCH-1
    fn text(&mut self, i: usize) -> Outcome<Option<String>> {
        Ok(self.0.take_opt(i).ok_or("no such column")??)
    }
    // @implements BENCH-1
    fn time(&mut self, i: usize) -> Outcome<Option<String>> {
        Ok(match self.0.as_ref(i).ok_or("no such column")? {
            mysql::Value::NULL => None,
            mysql::Value::Date(y, m, d, h, min, s, _) => {
                Some(format!("{y:04}-{m:02}-{d:02} {h:02}:{min:02}:{s:02}"))
            }
            other => return Err(format!("a time as {other:?}").into()),
        })
    }
}
// @implements BENCH-1
#[cfg(feature = "livedb")]
struct MyDb {
    conn: mysql::Conn,
}
// @implements BENCH-1
#[cfg(feature = "livedb")]
impl Db for MyDb {
    // @implements BENCH-1
    fn dialect(&self) -> Dialect {
        Dialect::Mysql
    }
    // @implements BENCH-1
    fn fetch<T: FromRow>(&mut self, sql: &str, params: &[P]) -> Outcome<Vec<T>> {
        use mysql::prelude::Queryable;
        let mut out = Vec::new();
        for row in self.conn.exec_iter(sql, my_params(params))? {
            out.push(T::of(&mut MyRow(row?))?);
        }
        Ok(out)
    }
    // @implements BENCH-1
    fn run(&mut self, sql: &str, params: &[P]) -> Outcome<Option<i64>> {
        use mysql::prelude::Queryable;
        if params.is_empty() {
            self.conn.query_drop(sql)?;
        } else {
            self.conn.exec_drop(sql, my_params(params))?;
        }
        Ok(Some(self.conn.last_insert_id() as i64))
    }
}

// @implements BENCH-1
fn load_setup(dialect: &str) -> Setup {
    load_setup_at(dialect, env!("CARGO_MANIFEST_DIR"))
}

// @implements BENCH-1
#[cfg(feature = "livedb")]
fn open_pg() -> PgDb {
    PgDb {
        client: postgres::Client::connect(&postgres_conn(), postgres::NoTls)
            .expect("connect postgres"),
        stmts: std::collections::HashMap::new(),
    }
}

// @implements BENCH-1
#[cfg(feature = "livedb")]
fn open_mysql() -> MyDb {
    let opts = mysql::Opts::from_url(&mysql_url()).expect("parse mysql url");
    MyDb {
        conn: mysql::Conn::new(opts).expect("connect mysql"),
    }
}

/// An in-memory DB. A FILE-backed sqlite would make the baseline pay fsync/WAL the native in-memory cell never pays,
/// over-crediting native on writes.
// @implements BENCH-1
fn open_sqlite() -> SqliteDb {
    SqliteDb {
        conn: rusqlite::Connection::open_in_memory().expect("open sqlite"),
    }
}

// @implements BENCH-1
fn apply_schema(db: &mut impl Db, setup: &Setup) {
    for sql in &setup.schema {
        db.exec(sql, &[]).expect("schema");
    }
}
// @implements BENCH-1
fn reseed(db: &mut impl Db, setup: &Setup) {
    for sql in setup.delete.iter().chain(setup.insert.iter()) {
        db.exec(sql, &[]).expect("seed");
    }
}

/// One relation level's key set as the params the captured statement expects: on PostgreSQL an array per key
/// column (`= ANY(?::t[])` / `unnest(?::t[], ?::t[])`), on MySQL and SQLite one JSON array (`JSON_TABLE(?)` /
/// `json_each(?)`), of tuples for a composite key; never N placeholders. The array cast in the statement says which.
// @implements BENCH-1
fn key_params<const N: usize>(sql: &str, tuples: &[[i64; N]]) -> Vec<P> {
    // The children of one parent are read by `= ?`, which takes the key itself.
    if sql.contains(" = ?") {
        return vec![P::I(tuples[0][0])];
    }
    if sql.contains("[]") {
        let column = |c: usize| P::Ints(tuples.iter().map(|t| t[c]).collect());
        return (0..N).map(column).collect();
    }
    vec![P::S(json_key_set(tuples))]
}

/// The key set as JSON: an array of scalars for a single key, an array of tuples for a composite one.
// @implements BENCH-1
fn json_key_set<const N: usize>(tuples: &[[i64; N]]) -> String {
    if N > 1 {
        return serde_json::to_string(&tuples.iter().map(|t| &t[..]).collect::<Vec<_>>())
            .expect("the keys");
    }
    serde_json::to_string(&tuples.iter().map(|t| t[0]).collect::<Vec<_>>()).expect("the keys")
}

/// A row of a batch write: of a user to make, or of the name of one.
// @implements BENCH-1
#[derive(serde::Serialize)]
struct Record {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    name: String,
}

/// What an op is called with, made before the clock starts: an application has it.
// @implements BENCH-1
struct Input {
    values: serde_json::Value,
    records: Vec<Record>,
}

// @implements BENCH-1
fn input_of(setup: &Setup, op: &str, it: u64) -> Input {
    let values = setup.op_input(op, it);
    let text = |v: &serde_json::Value| v.as_str().map(str::to_string);
    let rows = values["rows"].as_array().map_or(&[][..], |rows| rows);
    let records = rows
        .iter()
        .map(|r| Record {
            id: r["id"].as_i64(),
            email: text(&r["email"]),
            name: text(&r["name"]).expect("a name"),
        })
        .collect();
    Input { values, records }
}

/// A batch write's record set as the param(s) the captured statement expects: ONE JSON array on
/// MySQL/SQLite, one array PER COLUMN on PostgreSQL (its `UNNEST` form takes column arrays). The payload
/// repeats once per `?` — updateMany's SET subquery and its WHERE each read it.
///
/// `columns` is the statement's OWN column list (`batchColumns`, read off the SQL by derive-ops.ts).
/// PostgreSQL's `UNNEST(?::int[], ?::text[]) AS v(id, name)` binds the Nth array to the Nth alias, so the
/// order is the statement's to choose; pinning it to a tuple position agreed with it only by accident.
/// The ids bind an int array, the other columns a text array — the rule the `?::int[]` / `?::text[]` casts state.
// @implements BENCH-1
fn batch_params(
    dialect: Dialect,
    sql: &str,
    mut records: Vec<Record>,
    columns: &[String],
) -> Vec<P> {
    let one: Vec<P> = if dialect == Dialect::Pg {
        // Bound as a real array — the `postgres` crate maps types strictly.
        columns
            .iter()
            .map(|col| match col.as_str() {
                "id" => P::Ints(records.iter().map(|r| r.id.expect("an id")).collect()),
                "email" => P::Strs(
                    records
                        .iter_mut()
                        .map(|r| r.email.take().expect("an email"))
                        .collect(),
                ),
                "name" => P::Strs(
                    records
                        .iter_mut()
                        .map(|r| std::mem::take(&mut r.name))
                        .collect(),
                ),
                other => panic!("no such column of a record: {other}"),
            })
            .collect()
    } else {
        // MySQL/SQLite take the whole record set as ONE JSON array param, read back BY NAME.
        vec![P::S(serde_json::to_string(&records).expect("the records"))]
    };
    match sql.matches('?').count() / one.len() {
        0 | 1 => one,
        reps => (0..reps).flat_map(|_| one.clone()).collect(),
    }
}

// ── the 19 ORM ops (contract.ts order). Each runs ONE logical op with its inputs, which are made
//    before the clock starts; mutating ops vary their UNIQUE column by the iteration. Fixed inputs mirror ops.ts (the SCP SSoT). ──────────────────────────
/// Run ONE op, issuing the statements the GENERATED module issues for this dialect (`sql` =
/// `setup.ops[op]`, captured at the runtime seam). The baseline hand-writes no SQL: the report divides
/// native by sdk, which only isolates the runtime's cost if both send the DB the same statements. What
/// stays hand-written is what a raw-driver user writes: param binding, decode, grouping children into
/// parents, and the transaction bracket.
// @implements BENCH-1
fn run_op(op: &str, input: Input, db: &mut impl Db, setup: &Setup) -> Outcome<Read> {
    if !TX_OPS.contains(&op) {
        return run_statements(op, input, db, setup);
    }
    db.exec("BEGIN", &[])?;
    let done = run_statements(op, input, db, setup).and_then(|read| {
        db.exec("COMMIT", &[])?;
        Ok(read)
    });
    if done.is_err() {
        let _ = db.exec("ROLLBACK", &[]); // the failure of the write is what the call gives
    }
    done
}

/// What an op read.
// @implements BENCH-1
enum Read {
    Users(Vec<SdkUser>),
    Posts(Vec<SdkPostFull>),
    Tenants(Vec<SdkTenantUser>),
    Written,
}

// @implements BENCH-1
impl Read {
    /// The rows in the result: those of the relations in their parents.
    // @implements BENCH-1
    fn rows(&self) -> usize {
        match self {
            Read::Users(users) => users
                .iter()
                .map(|u| 1 + u.posts.iter().map(|p| 1 + p.comments.len()).sum::<usize>())
                .sum(),
            Read::Posts(posts) => posts.len(),
            Read::Tenants(users) => users
                .iter()
                .map(|u| 1 + u.posts.iter().map(|p| 1 + p.comments.len()).sum::<usize>())
                .sum(),
            Read::Written => 0,
        }
    }
    // @implements BENCH-1
    fn digest(&self) -> String {
        match self {
            Read::Users(users) => digest(users, 2),
            Read::Posts(posts) => digest(posts, 2),
            Read::Tenants(users) => digest(users, 2),
            Read::Written => String::new(),
        }
    }
}

/// The op's statements, without the transaction every write runs in.
// @implements BENCH-1
fn run_statements(op: &str, input: Input, db: &mut impl Db, setup: &Setup) -> Outcome<Read> {
    let dialect = db.dialect();
    let sql = &setup.ops[op];
    let Input {
        values: inp,
        records,
    } = input;
    let text = |k: &str| {
        inp[k]
            .as_str()
            .unwrap_or_else(|| panic!("input {op}.{k} is not a string"))
            .to_string()
    };
    let int = |k: &str| {
        inp[k]
            .as_i64()
            .unwrap_or_else(|| panic!("input {op}.{k} is not a number"))
    };
    let rec = |i: usize| setup.recovery(op, i);
    match op {
        "findAll" => return Ok(Read::Users(db.query(&sql[0], &[])?)),
        "filterPaginateSort" => {
            // `published` is an integer column on every dialect (sqlite INTEGER / mysql TINYINT(1) /
            // pg SMALLINT — see orm-domain.ts `ddl`), and the seed binds 1/0 everywhere.
            return Ok(Read::Posts(db.query(&sql[0], &[P::I(int("published"))])?));
        }
        "findFirst" => return Ok(Read::Users(db.query(&sql[0], &[P::S(text("name"))])?)),
        "findUnique" => return Ok(Read::Users(db.query(&sql[0], &[P::S(text("email"))])?)),
        "nestedFindAll" => {
            let users = db.query(&sql[0], &[P::I(int("parents"))])?;
            return Ok(Read::Users(materialize_users_posts(db, users, &sql[1])?));
        }
        "nestedFindFirst" => {
            let users = db.query(&sql[0], &[P::S(text("name"))])?;
            return Ok(Read::Users(materialize_users_posts(db, users, &sql[1])?));
        }
        "nestedFindUnique" => {
            let users = db.query(&sql[0], &[P::S(text("email"))])?;
            return Ok(Read::Users(materialize_users_posts(db, users, &sql[1])?));
        }
        "nestedRelations" => {
            let users = db.query(&sql[0], &[P::I(int("parents"))])?;
            return Ok(Read::Users(materialize_users_posts_comments(
                db, users, &sql[1], &sql[2],
            )?));
        }
        "compositeRelations" => {
            return Ok(Read::Tenants(materialize_composite(
                db,
                sql,
                int("parents"),
            )?))
        }
        "create" => {
            db.exec(&sql[0], &[P::S(text("email")), P::S(text("name"))])?;
        }
        "update" => {
            db.exec(&sql[0], &[P::S(text("name")), P::I(int("id"))])?;
        }
        "upsert" => {
            // The captured statement declares ` RETURNING id`, so the baseline reads the id back too.
            let _ = db.write_returning_id(
                &sql[0],
                &[P::S(text("email")), P::S(text("name"))],
                rec(0).as_ref(),
            )?;
        }
        "createMany" | "upsertMany" | "updateMany" => {
            // The SAME 10 records the native module writes, bound the way the statement asks for them.
            let cols = setup.batch_columns(op);
            db.exec(&sql[0], &batch_params(dialect, &sql[0], records, &cols))?;
        }
        "nestedCreate" | "nestedUpsert" => {
            let uid = db.write_returning_id(
                &sql[0],
                &[P::S(text("email")), P::S(text("name"))],
                rec(0).as_ref(),
            )?;
            db.exec(&sql[1], &[P::I(uid), P::S(text("title"))])?;
        }
        "nestedUpdate" => {
            db.exec(&sql[0], &[P::S(text("name")), P::I(int("id"))])?;
            db.exec(&sql[1], &[P::S(text("title")), P::I(int("id"))])?;
        }
        "delete" => {
            let uid = db.write_returning_id(
                &sql[0],
                &[P::S(text("email")), P::S(text("name"))],
                rec(0).as_ref(),
            )?;
            db.exec(&sql[1], &[P::I(uid)])?;
        }
        other => panic!("unknown op {other:?}"),
    }
    Ok(Read::Written)
}

// ── nested materialization (fair vs the native cell) ──────────────────────────────────────────────────
// The native ORM assembles a nested TYPED object graph: each parent record shallow-copied with its child
// list nested under the relation key (the runtime `group_children` builds it; the generated de-box holds
// it). The SDK mirrors that here — decode every selected column into a plain typed struct and ATTACH the
// grouped children into their parent BY MOVE (drain the group map into `parent.children`, no per-parent
// clone). The fully-assembled `Vec<Parent-with-children>` is what the op arm holds via `black_box(&roots)`.
//
// The struct payload fields (email/name/title/body) are decoded-then-held (the same de-box the native
// pays) but never read downstream — only the key columns drive the grouping — so `dead_code` is expected.
// @implements BENCH-1
#[allow(dead_code)]
struct SdkUser {
    id: i64,
    email: Option<String>,
    name: Option<String>,
    posts: Vec<SdkPost>,
}
/// `filterPaginateSort`'s row: a post without its comments.
// @implements BENCH-1
#[allow(dead_code)]
struct SdkPostFull {
    id: i64,
    title: Option<String>,
    content: Option<String>,
    published: Option<i64>,
    author_id: Option<i64>,
    created_at: Option<String>,
}
// @implements BENCH-1
#[allow(dead_code)]
struct SdkPost {
    id: i64,
    title: Option<String>,
    content: Option<String>,
    published: Option<i64>,
    author_id: Option<i64>,
    created_at: Option<String>,
    comments: Vec<SdkComment>,
}
// @implements BENCH-1
#[allow(dead_code)]
struct SdkComment {
    id: i64,
    body: Option<String>,
    post_id: Option<i64>,
}
// @implements BENCH-1
#[allow(dead_code)]
struct SdkTenantUser {
    tenant_id: i64,
    user_id: i64,
    name: Option<String>,
    posts: Vec<SdkTenantPost>,
}
// @implements BENCH-1
#[allow(dead_code)]
struct SdkTenantPost {
    tenant_id: i64,
    post_id: i64,
    user_id: Option<i64>,
    title: Option<String>,
    comments: Vec<SdkTenantComment>,
}
// @implements BENCH-1
#[allow(dead_code)]
struct SdkTenantComment {
    tenant_id: i64,
    comment_id: i64,
    post_id: Option<i64>,
    body: Option<String>,
}

// @implements BENCH-1
impl FromRow for SdkUser {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(SdkUser {
            id: r.key(0)?,
            email: r.text(1)?,
            name: r.text(2)?,
            posts: Vec::new(),
        })
    }
}
// @implements BENCH-1
impl FromRow for SdkPostFull {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(SdkPostFull {
            id: r.key(0)?,
            title: r.text(1)?,
            content: r.text(2)?,
            published: r.int(3)?,
            author_id: r.int(4)?,
            created_at: r.time(5)?,
        })
    }
}
// @implements BENCH-1
impl FromRow for SdkPost {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(SdkPost {
            id: r.key(0)?,
            title: r.text(1)?,
            content: r.text(2)?,
            published: r.int(3)?,
            author_id: r.int(4)?,
            created_at: r.time(5)?,
            comments: Vec::new(),
        })
    }
}
// @implements BENCH-1
impl FromRow for SdkComment {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(SdkComment {
            id: r.key(0)?,
            body: r.text(1)?,
            post_id: r.int(2)?,
        })
    }
}
// @implements BENCH-1
impl FromRow for SdkTenantUser {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(SdkTenantUser {
            tenant_id: r.key(0)?,
            user_id: r.key(1)?,
            name: r.text(2)?,
            posts: Vec::new(),
        })
    }
}
// @implements BENCH-1
impl FromRow for SdkTenantPost {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(SdkTenantPost {
            tenant_id: r.key(0)?,
            post_id: r.key(1)?,
            user_id: r.int(2)?,
            title: r.text(3)?,
            comments: Vec::new(),
        })
    }
}
// @implements BENCH-1
impl FromRow for SdkTenantComment {
    // @implements BENCH-1
    fn of(r: &mut impl Row) -> Outcome<Self> {
        Ok(SdkTenantComment {
            tenant_id: r.key(0)?,
            comment_id: r.key(1)?,
            post_id: r.int(2)?,
            body: r.text(3)?,
        })
    }
}

rows!(SdkUser: id, email, name; row => row.posts);
rows!(SdkPostFull: id, title, content, published, author_id, created_at);
rows!(SdkPost: id, title, content, published, author_id, created_at; row => row.comments);
rows!(SdkComment: id, post_id, body);
rows!(SdkTenantUser: tenant_id, user_id, name; row => row.posts);
rows!(SdkTenantPost: tenant_id, post_id, user_id, title; row => row.comments);
rows!(SdkTenantComment: tenant_id, comment_id, post_id, body);

/// Read the batched child posts for `users`, decode them into typed `SdkPost` structs, and attach each
/// group into its parent user BY MOVE (2 queries total; the parent read already happened in the op arm).
// @implements BENCH-1
fn materialize_users_posts(
    db: &mut impl Db,
    mut users: Vec<SdkUser>,
    child_sql: &str,
) -> Outcome<Vec<SdkUser>> {
    let ids: Vec<[i64; 1]> = users.iter().map(|u| [u.id]).collect();
    if ids.is_empty() {
        return Ok(users);
    }
    let posts: Vec<SdkPost> = db.query(child_sql, &key_params(child_sql, &ids))?;
    // group posts by author_id, then MOVE each group into its parent user.
    let mut by_author: HashMap<i64, Vec<SdkPost>> = HashMap::new();
    for p in posts {
        by_author
            .entry(p.author_id.unwrap_or(0))
            .or_default()
            .push(p);
    }
    for u in &mut users {
        u.posts = by_author.remove(&u.id).unwrap_or_default();
    }
    Ok(users)
}

/// 3-level chain: read batched posts then batched comments, assemble the full nested typed graph
/// (comments MOVED into posts by post_id, posts MOVED into users by author_id). 3 queries total.
// @implements BENCH-1
fn materialize_users_posts_comments(
    db: &mut impl Db,
    mut users: Vec<SdkUser>,
    post_sql: &str,
    comment_sql: &str,
) -> Outcome<Vec<SdkUser>> {
    let uids: Vec<[i64; 1]> = users.iter().map(|u| [u.id]).collect();
    if uids.is_empty() {
        return Ok(users);
    }
    let mut posts: Vec<SdkPost> = db.query(post_sql, &key_params(post_sql, &uids))?;
    let pids: Vec<[i64; 1]> = posts.iter().map(|p| [p.id]).collect();
    if !pids.is_empty() {
        let comments: Vec<SdkComment> = db.query(comment_sql, &key_params(comment_sql, &pids))?;
        let mut by_post: HashMap<i64, Vec<SdkComment>> = HashMap::new();
        for c in comments {
            by_post.entry(c.post_id.unwrap_or(0)).or_default().push(c);
        }
        for p in &mut posts {
            p.comments = by_post.remove(&p.id).unwrap_or_default();
        }
    }
    let mut by_author: HashMap<i64, Vec<SdkPost>> = HashMap::new();
    for p in posts {
        by_author
            .entry(p.author_id.unwrap_or(0))
            .or_default()
            .push(p);
    }
    for u in &mut users {
        u.posts = by_author.remove(&u.id).unwrap_or_default();
    }
    Ok(users)
}

/// compositeRelations: tenant_users(tenant=1) → batched tenant_posts by (tenant_id,user_id) → batched
/// tenant_comments by (tenant_id,post_id). 3 queries; assembled into the nested typed graph keyed on the
/// FULL composite (tenant_id,*) tuple (comments MOVED into posts, posts MOVED into users).
// @implements BENCH-1
fn materialize_composite(
    db: &mut impl Db,
    sql: &[String],
    parents: i64,
) -> Outcome<Vec<SdkTenantUser>> {
    let mut tusers: Vec<SdkTenantUser> = db.query(&sql[0], &[P::I(parents)])?;
    if tusers.is_empty() {
        return Ok(tusers);
    }
    // batched posts by (tenant_id, user_id) — the key set as the generated module binds it
    let ukeys: Vec<[i64; 2]> = tusers.iter().map(|u| [u.tenant_id, u.user_id]).collect();
    let mut tposts: Vec<SdkTenantPost> = db.query(&sql[1], &key_params(&sql[1], &ukeys))?;
    if !tposts.is_empty() {
        // batched comments by (tenant_id, post_id)
        let pkeys: Vec<[i64; 2]> = tposts.iter().map(|p| [p.tenant_id, p.post_id]).collect();
        let tcomments: Vec<SdkTenantComment> = db.query(&sql[2], &key_params(&sql[2], &pkeys))?;
        let mut by_post: HashMap<(i64, i64), Vec<SdkTenantComment>> = HashMap::new();
        for c in tcomments {
            by_post
                .entry((c.tenant_id, c.post_id.unwrap_or(0)))
                .or_default()
                .push(c);
        }
        for p in &mut tposts {
            p.comments = by_post
                .remove(&(p.tenant_id, p.post_id))
                .unwrap_or_default();
        }
    }
    let mut by_user: HashMap<(i64, i64), Vec<SdkTenantPost>> = HashMap::new();
    for p in tposts {
        by_user
            .entry((p.tenant_id, p.user_id.unwrap_or(0)))
            .or_default()
            .push(p);
    }
    for u in &mut tusers {
        u.posts = by_user
            .remove(&(u.tenant_id, u.user_id))
            .unwrap_or_default();
    }
    Ok(tusers)
}

/// The writes: each is one transaction.
// @implements BENCH-1
const TX_OPS: &[&str] = &[
    "create",
    "update",
    "upsert",
    "createMany",
    "upsertMany",
    "updateMany",
    "nestedCreate",
    "nestedUpsert",
    "nestedUpdate",
    "delete",
];

// @implements BENCH-1
const OPS: &[&str] = &[
    "findAll",
    "filterPaginateSort",
    "findFirst",
    "findUnique",
    "nestedFindAll",
    "nestedFindFirst",
    "nestedFindUnique",
    "create",
    "nestedCreate",
    "update",
    "nestedUpdate",
    "upsert",
    "nestedUpsert",
    "delete",
    "createMany",
    "upsertMany",
    "updateMany",
    "nestedRelations",
    "compositeRelations",
];

/// Runs `$run` with the driver of `$dialect`: each has a type of its own, so no call is looked up at run time.
macro_rules! on_driver {
    ($dialect:expr, |$db:ident| $run:expr) => {
        match $dialect.as_str() {
            "sqlite" => {
                let $db = open_sqlite();
                $run
            }
            #[cfg(feature = "livedb")]
            "postgres" => {
                let $db = open_pg();
                $run
            }
            #[cfg(feature = "livedb")]
            "mysql" => {
                let $db = open_mysql();
                $run
            }
            other => panic!(
                "orm_bench_sdk: unknown or unbuilt target {other:?} (sqlite|postgres|mysql; the live \
                 targets need --features livedb)"
            ),
        }
    };
}

// @implements BENCH-1
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("safety") {
        let dialect = args.get(2).expect("safety <dialect>").clone();
        on_driver!(&dialect, |db| run_safety(&dialect, db));
        return;
    }
    let dialect = args
        .get(1)
        .expect("usage: orm_bench_sdk <dialect> [reps] [warmup]")
        .clone();
    let reps: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(300);
    let warmup: u64 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(30);

    on_driver!(&dialect, |db| measure(&dialect, reps, warmup, db));
}

// @implements BENCH-1
fn measure(dialect: &str, reps: u64, warmup: u64, mut db: impl Db) {
    let setup = load_setup(dialect);
    apply_schema(&mut db, &setup);
    println!("cell,dialect,op,iter,us,rows");
    for op in OPS {
        // Re-seed before each op so reads see the seed state and writes start clean.
        reseed(&mut db, &setup);
        // One UN-TIMED probe measures the rows this op moves — the per-row denominator (#170).
        ROW_COUNT.store(0, Ordering::SeqCst);
        run_op(op, input_of(&setup, op, 0), &mut db, &setup).expect(op);
        let rows = ROW_COUNT.load(Ordering::SeqCst);
        for it in 0..warmup {
            std::hint::black_box(
                run_op(op, input_of(&setup, op, it + 1), &mut db, &setup).expect(op),
            );
        }
        for it in 0..reps {
            // Unique iteration id: the probe took 0, so warmup/timed start at 1.
            let input = input_of(&setup, op, it + warmup + 1);
            let t = Instant::now();
            std::hint::black_box(run_op(op, input, &mut db, &setup).expect(op));
            let us = t.elapsed().as_nanos() as f64 / 1e3;
            println!("sdk,{dialect},{op},{it},{us:.3},{rows}");
        }
    }
}

// ── The safety + fairness proof: EVERY op's statement count AND the rows it moves, both from the ONE
// exec seam. Covering all 19 ops (the earlier form printed 6 and asserted none of them) is what lets this
// baseline's row yield be compared against the native cell's — the check #170 had no surface for.
// @implements BENCH-1
fn run_safety(dialect: &str, mut db: impl Db) {
    let setup = load_setup(dialect);
    apply_schema(&mut db, &setup);
    // A relation op is 1 parent + 1 batched child PER LEVEL (N+1-free, independent of the row count); a
    // write is BEGIN + its statements + COMMIT, and a batch write is ONE statement for 10 records.
    let expected: &[(&str, usize)] = &[
        ("nestedFindAll", 2),
        ("nestedFindFirst", 2),
        ("nestedFindUnique", 2),
        ("nestedRelations", 3),
        ("compositeRelations", 3),
        ("create", 3),
        ("update", 3),
        ("upsert", 3),
        ("createMany", 3),
        ("upsertMany", 3),
        ("updateMany", 3),
        ("nestedCreate", 4),
        ("nestedUpsert", 4),
        ("nestedUpdate", 4),
        ("delete", 4),
    ];
    println!("op                    statements  rows");
    for op in OPS {
        reseed(&mut db, &setup); // clean fixture per op
        QUERY_COUNT.store(0, Ordering::SeqCst);
        ROW_COUNT.store(0, Ordering::SeqCst);
        let read = run_op(op, input_of(&setup, op, 0), &mut db, &setup).expect(op);
        let stmts = QUERY_COUNT.load(Ordering::SeqCst);
        let rows = ROW_COUNT.load(Ordering::SeqCst);
        if let Some((_, n)) = expected.iter().find(|(name, _)| name == op) {
            assert_eq!(stmts, *n, "{op} statement-count regression");
        }
        if !TX_OPS.contains(op) {
            assert_eq!(read.rows(), rows, "{op}: rows left out of the result");
        }
        let mut result = match &read {
            Read::Written => {
                let lines: Vec<Line> = db.fetch(&setup.written, &[]).expect("the lines");
                written_digest(lines.into_iter().map(|line| line.0).collect())
            }
            read => read.digest(),
        };
        for it in setup.compared(op) {
            result += "/";
            result += &run_op(op, input_of(&setup, op, it), &mut db, &setup)
                .expect(op)
                .digest();
        }
        // The ONE format every cell prints, so `run-cells.sh` can hold the ten cells to the same
        // statements and rows per op instead of ten human tables being eyeballed.
        println!("proof,sdk,{dialect},{op},{stmts},{rows},{result}");
        println!("{op:<20}  {stmts:<10}  {rows:<6} ok");
    }
}
