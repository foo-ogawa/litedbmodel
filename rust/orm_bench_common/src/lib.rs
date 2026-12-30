//! The seed SSoT + connection targets shared by both rust ORM-bench cells.

/// One dialect's setup, read from `benchmark/crosslang/.setup/<dialect>.json` (emitted from
/// orm-domain.ts): `schema` = drop+create, applied once at open; `delete`+`insert` = the canonical
/// 110-user fixture as literal SQL, re-applied before each op. No cell hand-writes a schema or a seed.
// @implements BENCH-1
pub struct Setup {
    pub schema: Vec<String>,
    pub delete: Vec<String>,
    pub insert: Vec<String>,
    /// Reads what a write left (emit-setup.ts).
    pub written: String,
    /// The statements each op issues, in order, captured from the GENERATED module at the runtime seam
    /// (`lm_orm_native sql`). The SDK baseline executes THESE rather than hand-writing its own SQL: the
    /// report divides native by sdk, which only isolates the runtime's cost if both send the same
    /// statements. SQL is a property of the dialect, not of the language.
    pub ops: std::collections::HashMap<String, Vec<String>>,
    /// The values each op BINDS, from the axis SSoT (benchmark/crosslang/contract.ts), with `{it}`
    /// still in place — [`op_input`] resolves it per iteration. Declared rather than captured, since it
    /// is what the cells supply, and read here so neither rust cell spells a value out: two cells
    /// binding different values do different work even on identical SQL, which is exactly what a
    /// rows/op check cannot see (#172).
    pub inputs: serde_json::Value,
    /// See [`Setup::compared`].
    pub compared: serde_json::Value,
    /// Per op, one entry per statement in [`Setup::ops`]: the MySQL RETURNING recovery, or null where
    /// the statement needs none. Absent for PostgreSQL and SQLite, which execute the declared
    /// `RETURNING id` as written. Derived from the captured write by the library's own
    /// `buildMysqlReselect` (benchmark/crosslang/derive-ops.ts), never hand-copied.
    pub recover: serde_json::Value,
    /// Per batch-write op, the columns its statement reads. PostgreSQL's `UNNEST` binds one array PER
    /// COLUMN, so the order is the statement's; MySQL and SQLite read one JSON payload by name.
    pub batch_columns: serde_json::Value,
}

/// How the key of the row a MySQL write wrote is got: run `write_sql`, then `select_sql` with the params of the write at
/// `binds`. All of it is ONE logical statement — what the runtime's seam counts — the `OpRecovery` of
/// `benchmark/crosslang/derive-ops.ts`.
// @implements BENCH-1
#[derive(Clone, Debug)]
pub struct Recovery {
    pub write_sql: String,
    pub select_sql: String,
    pub binds: Vec<usize>,
    /// Non-empty: the insert id is the returned row, and nothing is read after the write.
    pub id_column: String,
}

// @implements BENCH-1
impl Setup {
    /// The iterations the cells compare the values of besides iteration 0.
    // @implements BENCH-1
    pub fn compared(&self, op: &str) -> Vec<u64> {
        let of = self.compared[op].as_array();
        of.map(|its| {
            its.iter()
                .map(|it| it.as_u64().expect("an iteration"))
                .collect()
        })
        .unwrap_or_default()
    }

    /// `op`'s declared input scope for iteration `it`, with `{it}` — the ONE substitution the artifact
    /// carries — replaced throughout, so an op with a UNIQUE column stays insertable in a timed loop.
    // @implements BENCH-1
    pub fn op_input(&self, op: &str, it: u64) -> serde_json::Value {
        let declared = self
            .inputs
            .get(op)
            .unwrap_or_else(|| panic!("no declared inputs for op {op}"));
        resolve_it(declared, &it.to_string())
    }

    /// The recovery for statement `index` of `op`, or None where the database executes the declared
    /// RETURNING itself (every PostgreSQL and SQLite statement, and most MySQL ones).
    // @implements BENCH-1
    pub fn recovery(&self, op: &str, index: usize) -> Option<Recovery> {
        let entry = self.recover.get(op)?.get(index)?;
        if entry.is_null() {
            return None;
        }
        Some(Recovery {
            write_sql: entry["writeSql"].as_str().expect("writeSql").to_string(),
            select_sql: entry["selectSql"].as_str().expect("selectSql").to_string(),
            binds: entry["binds"]
                .as_array()
                .unwrap_or_else(|| panic!("recovery {op}[{index}]: `binds` not an array"))
                .iter()
                .map(|i| i.as_u64().expect("bind index") as usize)
                .collect(),
            id_column: entry["idColumn"].as_str().expect("idColumn").to_string(),
        })
    }

    /// The columns `op`'s batch statement reads, in its own order — a HARD failure when absent, since
    /// binding a batch write without the statement's column order is exactly the guess this removes.
    // @implements BENCH-1
    pub fn batch_columns(&self, op: &str) -> Vec<String> {
        self.batch_columns
            .get(op)
            .and_then(|c| c.as_array())
            .unwrap_or_else(|| panic!("no batchColumns for op {op}"))
            .iter()
            .map(|c| c.as_str().expect("column name").to_string())
            .collect()
    }
}

/// Substitute `{it}` in every string of a declared input value.
// @implements BENCH-1
fn resolve_it(value: &serde_json::Value, it: &str) -> serde_json::Value {
    match value {
        serde_json::Value::String(s) => serde_json::Value::String(s.replace("{it}", it)),
        // A list of numbers has one for each iteration.
        serde_json::Value::Array(a) if a[0].is_number() => {
            let it: usize = it.parse().expect("an iteration");
            a[(it + a.len() - 1) % a.len()].clone()
        }
        serde_json::Value::Array(a) => {
            serde_json::Value::Array(a.iter().map(|v| resolve_it(v, it)).collect())
        }
        serde_json::Value::Object(o) => serde_json::Value::Object(
            o.iter()
                .map(|(k, v)| (k.clone(), resolve_it(v, it)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Read one dialect's setup. Anchored on the CALLER's manifest dir, which is `rust/<cell>/`.
// @implements BENCH-1
pub fn load_setup(dialect: &str, manifest_dir: &str) -> Setup {
    let path = format!("{manifest_dir}/../../benchmark/crosslang/.setup/{dialect}.json");
    let txt =
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read seed SSoT {path}: {e}"));
    let v: serde_json::Value =
        serde_json::from_str(&txt).unwrap_or_else(|e| panic!("parse {path}: {e}"));
    let arr = |k: &str| {
        v[k].as_array()
            .unwrap_or_else(|| panic!("{path}: `{k}` not an array"))
            .iter()
            .map(|s| s.as_str().expect("statement is a string").to_string())
            .collect::<Vec<_>>()
    };
    let ops = v["ops"]
        .as_object()
        .map(|m| {
            m.iter()
                .map(|(k, list)| {
                    let stmts = list
                        .as_array()
                        .unwrap_or_else(|| panic!("{path}: ops.{k} not an array"))
                        .iter()
                        .map(|s| s.as_str().expect("statement is a string").to_string())
                        .collect();
                    (k.clone(), stmts)
                })
                .collect()
        })
        .unwrap_or_else(|| panic!("{path}: no `ops` — run `lm_orm_native sql` for this dialect"));
    let field = |k: &str| v.get(k).cloned().unwrap_or(serde_json::Value::Null);
    Setup {
        written: v["written"]
            .as_str()
            .expect("`written` is a statement")
            .to_string(),
        schema: arr("schema"),
        delete: arr("delete"),
        insert: arr("insert"),
        ops,
        inputs: v
            .get("inputs")
            .cloned()
            .unwrap_or_else(|| panic!("{path}: no `inputs` — run `emit-setup.ts` for this scale")),
        // Absent on PostgreSQL and SQLite, which need no recovery; `recovery()` then reports None.
        recover: field("recover"),
        compared: field("compared"),
        batch_columns: field("batchColumns"),
    }
}

// @implements BENCH-1
fn env_or(k: &str, def: &str) -> String {
    std::env::var(k)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| def.to_string())
}

/// The libpq connection string for the bench Postgres, from the same `TEST_DB_*` environment the
/// conformance live legs use. The connection target is env, never an argv-passed DSN: a second knob
/// beside the dialect is a knob the two can disagree on.
// @implements BENCH-1
pub fn postgres_conn() -> String {
    format!(
        "host={} port={} user={} password={} dbname={}",
        env_or("TEST_DB_HOST", "localhost"),
        env_or("TEST_DB_PORT", "5433"),
        env_or("TEST_DB_USER", "testuser"),
        env_or("TEST_DB_PASSWORD", "testpass"),
        env_or("TEST_DB_NAME", "testdb")
    )
}

/// The URL for the bench MySQL, from the same `TEST_MYSQL_*` environment.
// @implements BENCH-1
pub fn mysql_url() -> String {
    format!(
        "mysql://{}:{}@{}:{}/{}",
        env_or("TEST_MYSQL_USER", "testuser"),
        env_or("TEST_MYSQL_PASSWORD", "testpass"),
        env_or("TEST_MYSQL_HOST", "127.0.0.1"),
        env_or("TEST_MYSQL_PORT", "3307"),
        env_or("TEST_MYSQL_DB", "testdb")
    )
}

/// The CRC-32 of what a read returned: a line for each row (`name=value`, tab-separated, `\N` for a NULL), followed by those of
/// its relations. Each list is sorted, for a read may leave the order of equal rows to the database. Every cell of every
/// language prints it in its proof line, so run-cells.sh sees that all returned the same values, each under its parent.
// @implements BENCH-1
/// `levels` is how many relations, one in another, the read has.
pub fn digest(result: &dyn Rows, levels: usize) -> String {
    crc32(&result.text(levels))
}

/// The CRC-32 of what a write left in the database: the lines [`Setup::written`] reads, sorted.
// @implements BENCH-1
pub fn written_digest(mut lines: Vec<String>) -> String {
    lines.sort_unstable();
    crc32(
        &lines
            .into_iter()
            .map(|line| line + "\n")
            .collect::<String>(),
    )
}

// @implements BENCH-1
fn crc32(text: &str) -> String {
    let sum = text.bytes().fold(!0u32, |sum, byte| {
        (0..8).fold(sum ^ u32::from(byte), |s, _| {
            (s >> 1) ^ (0xEDB8_8320 & (s & 1).wrapping_neg())
        })
    });
    format!("{:08x}", !sum)
}

/// What [`digest`] reads: rows, and the rows of their relations.
// @implements BENCH-1
pub trait Rows {
    // @implements BENCH-1
    fn text(&self, levels: usize) -> String;
}
// @implements BENCH-1
impl<T: Rows> Rows for Vec<T> {
    // @implements BENCH-1
    fn text(&self, levels: usize) -> String {
        self.as_slice().text(levels)
    }
}
// @implements BENCH-1
impl<T: Rows> Rows for [T] {
    // @implements BENCH-1
    fn text(&self, levels: usize) -> String {
        let mut rows: Vec<String> = self.iter().map(|row| row.text(levels)).collect();
        rows.sort_unstable();
        rows.concat()
    }
}
// @implements BENCH-1
impl<T: Rows> Rows for Option<T> {
    // @implements BENCH-1
    fn text(&self, levels: usize) -> String {
        self.as_ref()
            .map(|row| row.text(levels))
            .unwrap_or_default()
    }
}

/// A cell of a row, as its text.
// @implements BENCH-1
pub trait Cell {
    // @implements BENCH-1
    fn text(&self) -> String;
}
// @implements BENCH-1
impl Cell for i64 {
    // @implements BENCH-1
    fn text(&self) -> String {
        self.to_string()
    }
}
// @implements BENCH-1
impl Cell for Option<i64> {
    // @implements BENCH-1
    fn text(&self) -> String {
        self.map_or("\\N".to_string(), |n| n.to_string())
    }
}
// @implements BENCH-1
impl Cell for Option<String> {
    // @implements BENCH-1
    fn text(&self) -> String {
        self.clone().unwrap_or("\\N".to_string())
    }
}

/// `rows!(Type: columns…; row => its relation)`: the columns in the order of the digest (tenant_id, id, comment_id, post_id, user_id,
/// email, name, title, content, published, author_id, body, created_at).
#[macro_export]
macro_rules! rows {
    ($type:ty: $($column:ident),+ $(; $row:ident => $relation:expr)?) => {
        impl $crate::Rows for $type {
            #[allow(unused_variables)]
            fn text(&self, levels: usize) -> String {
                let cells = [$(format!("{}={}", stringify!($column).replace('_', ""), $crate::Cell::text(&self.$column))),+];
                let line = cells.join("\t") + "\n";
                $(if levels > 0 {
                    let $row = self;
                    return line + &$crate::Rows::text(&$relation[..], levels - 1);
                })?
                line
            }
        }
    };
}
