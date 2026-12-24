//! NATIVE-codegen ORM-bench cell (epic #123) — self-measure the covered ORM ops through the
//! litedbmodel-GENERATED modules + `litedbmodel_runtime`, and print a flat CSV
//! (`cell,dialect,op,iter,us`) the TS collector aggregates.
//!
//! This binary is a litedbmodel-CONSUMER: for each op it awaits the sole GENERATED public entry
//! `<method>(<positional params>)` with native arguments. It supplies NO `node_*` and holds NO
//! hand-written exec seam: a generated function calls `litedbmodel_runtime::rt`, on the context the
//! consumer sets around it (`with_ambient_context`, or `transaction` for an op that writes). Relations
//! are N+1-free: 1 parent query + 1 batched child query per level (nestedFindAll=2, nestedRelations=3).
//!
//! The ops run one after the other on a tokio of ONE thread, which also drives the connection: what is
//! measured is an op, not the hand-over between threads.
//!
//! Usage: `orm_bench [reps] [warmup]`, or `orm_bench safety`. The TARGET DB is a BUILD-time choice
//! (`--features target_postgres` / `target_mysql`, default sqlite), never an argument — see gen/mod.rs.

#[path = "gen/mod.rs"]
mod gen;

use litedbmodel_runtime::{
    create_middleware, for_driver, raw_execute, transaction, use_middleware, with_ambient_context,
    with_middleware_scope, BehaviorError, Driver, ExecutionContext, Next, SeamResult, SqlFailure,
    SqlHook, SqliteDriver, TransactionOptions, TxDialect, Value,
};
#[cfg(feature = "livedb")]
use litedbmodel_runtime::{MysqlDriver, PostgresDriver};
use orm_bench_common::{load_setup as load_setup_at, Setup};
#[cfg(feature = "livedb")]
use orm_bench_common::{mysql_url, postgres_conn};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use gen::active as bg;

// ── the ONE observation seam: statements AND rows ────────────────────────────────────────────────
// Both counters ride the runtime's SQL middleware — the SAME lens the go / python / php / ts cells use.
// It sees every statement, the runtime's OWN BEGIN and COMMIT included, and the rows a read returned —
// the report's per-row denominator (#170). The N+1 proof: a batched relation runs 1 parent + 1 batched
// child per level = 2 / 3 (not 1+N).
static STMT_COUNT: AtomicUsize = AtomicUsize::new(0);
static ROW_COUNT: AtomicUsize = AtomicUsize::new(0);

struct Count;
impl SqlHook for Count {
    async fn wrap(
        &self,
        sql: &str,
        params: &[Value],
        next: Next<'_>,
    ) -> Result<SeamResult, SqlFailure> {
        STMT_COUNT.fetch_add(1, Ordering::Relaxed);
        let out = next.run(sql, params).await?;
        if let SeamResult::Rows(rows) = &out {
            ROW_COUNT.fetch_add(rows.len(), Ordering::Relaxed);
        }
        Ok(out)
    }
}

/// Run ONE op once, UN-TIMED, with the counting hook registered, and report its `(statements, rows)` —
/// the safety assertion's input and the report's per-row denominator, measured in one place. The hook is
/// limited to this scope, so the published latencies never pay to observe it. The caller seeds first.
async fn probe(ctx: &ExecutionContext, setup: &Setup, op: &str) -> (usize, usize) {
    STMT_COUNT.store(0, Ordering::SeqCst);
    ROW_COUNT.store(0, Ordering::SeqCst);
    with_middleware_scope(async {
        use_middleware(&create_middleware(Some(Count), None::<fn()>));
        run_op(ctx, setup, op, 0).await;
    })
    .await;
    (
        STMT_COUNT.load(Ordering::SeqCst),
        ROW_COUNT.load(Ordering::SeqCst),
    )
}

// The seed SSoT loader + connection targets are SHARED with the SDK cell (rust/orm_bench_common) —
// both used to carry a verbatim copy.
fn load_setup(dialect: &str) -> Setup {
    load_setup_at(dialect, env!("CARGO_MANIFEST_DIR"))
}

/// The context on a freshly made schema.
async fn open(setup: &Setup) -> ExecutionContext {
    let driver: Arc<dyn Driver> = match gen::TARGET {
        "sqlite" => Arc::new(SqliteDriver::in_memory(&[]).expect("open in-memory sqlite")),
        #[cfg(feature = "livedb")]
        "postgres" => {
            Arc::new(PostgresDriver::connect(&postgres_conn()).expect("connect postgres"))
        }
        #[cfg(feature = "livedb")]
        "mysql" => Arc::new(
            MysqlDriver::connect(&mysql_url())
                .await
                .expect("connect mysql"),
        ),
        other => panic!("orm_bench: unknown target {other:?}"),
    };
    let ctx = for_driver(driver);
    run_all(&ctx, &setup.schema).await;
    ctx
}
async fn run_all(ctx: &ExecutionContext, statements: &[String]) {
    for sql in statements {
        raw_execute(ctx, sql, &[], true)
            .await
            .unwrap_or_else(|e| panic!("`{sql}`: {}", e.message));
    }
}

// ── seed: DELETE + INSERT the canonical fixture (schema already applied at open) ────────────────────
// Re-run before each op so reads see a stable seed and writes start clean. Real nested data (users →
// posts → comments; tenant users → tenant posts) so the N+1 proof is meaningful (2/3 queries returning
// real children, not 1+N).
async fn seed(ctx: &ExecutionContext, setup: &Setup) {
    run_all(ctx, &setup.delete).await;
    run_all(ctx, &setup.insert).await;
}

/// The ops that write. They run in a transaction, the consumer's part: the generated function emits no
/// BEGIN and no COMMIT.
const WRITE_OPS: &[&str] = &[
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

/// ONE logical op for iteration `it` (mutating ops vary their UNIQUE column).
async fn run_op(ctx: &ExecutionContext, setup: &Setup, op: &str, it: u64) {
    let done = if WRITE_OPS.contains(&op) {
        let dialect = TxDialect::parse(gen::TARGET).expect("a dialect");
        transaction(ctx, dialect, &TransactionOptions::default(), |_| {
            call(setup, op, it)
        })
        .await
    } else {
        with_ambient_context(ctx, call(setup, op, it)).await
    };
    done.unwrap_or_else(|e| panic!("{op}: {}", e.message));
}

async fn call(setup: &Setup, op: &str, it: u64) -> Result<(), BehaviorError> {
    let inp = setup.op_input(op, it);
    let text = |k: &str| {
        inp[k]
            .as_str()
            .unwrap_or_else(|| panic!("input {op}.{k} is not a string"))
    };
    let int = |k: &str| {
        inp[k]
            .as_i64()
            .unwrap_or_else(|| panic!("input {op}.{k} is not a number"))
    };
    match op {
        "findAll" => {
            bg::find_all().await?;
        }
        // `published` is INTEGER, so the generated parameter is `i64`.
        "filterPaginateSort" => {
            bg::filter_paginate_sort(int("published")).await?;
        }
        "findFirst" => {
            bg::find_first(text("name")).await?;
        }
        "findUnique" => {
            bg::find_unique(text("email")).await?;
        }
        "nestedFindAll" => {
            bg::nested_find_all().await?;
        }
        "nestedFindFirst" => {
            bg::nested_find_first(text("name")).await?;
        }
        "nestedFindUnique" => {
            bg::nested_find_unique(text("email")).await?;
        }
        "nestedRelations" => {
            bg::nested_relations().await?;
        }
        "compositeRelations" => {
            bg::composite_relations().await?;
        }
        "create" => {
            bg::create(Some(text("email")), Some(text("name"))).await?;
        }
        "update" => {
            bg::update(Some(text("name")), int("id")).await?;
        }
        "upsert" => {
            bg::upsert(Some(text("email")), Some(text("name"))).await?;
        }
        // 10 fresh rows: email is UNIQUE NOT NULL, so it varies per iteration.
        "createMany" => batch::create_many(records(&inp)).await?,
        // 10 rows keyed on email, idempotent across iterations.
        "upsertMany" => batch::upsert_many(records(&inp)).await?,
        // 10 rows keyed on id (1..=10): updates the seeded users, no-op for absent ids.
        "updateMany" => batch::update_many(records(&inp)).await?,
        // ── two statements: the second one uses the id the first one returned ──
        "nestedCreate" => {
            let user = bg::create_user(Some(text("email")), Some(text("name"))).await?;
            bg::create_post(Some(user.id), Some(text("title"))).await?;
        }
        "nestedUpsert" => {
            let user = bg::upsert_user(Some(text("email")), Some(text("name"))).await?;
            bg::create_post(Some(user.id), Some(text("title"))).await?;
        }
        "nestedUpdate" => {
            let user = bg::update_user(Some(text("name")), int("id")).await?;
            let user = user.expect("nestedUpdate: the seeded user");
            bg::retitle_posts(Some(text("title")), user.id).await?;
        }
        "delete" => {
            let user = bg::create_user(Some(text("email")), Some(text("name"))).await?;
            bg::remove_user(user.id).await?;
        }
        other => panic!("unknown op '{other}'"),
    }
    Ok(())
}

/// The DECLARED batch records (.setup/<dialect>.json `inputs`, from the axis SSoT), in the form the generated
/// signatures take: PostgreSQL binds one array per column, SQLite and MySQL one list of records.
fn records(inp: &serde_json::Value) -> &[serde_json::Value] {
    inp["rows"].as_array().expect("`rows` is a record array")
}
fn text_of(record: &serde_json::Value, key: &str) -> Option<String> {
    Some(record[key].as_str().expect("a text").to_string())
}
fn id_of(record: &serde_json::Value) -> i64 {
    record["id"].as_i64().expect("record.id")
}

#[cfg(feature = "target_postgres")]
mod batch {
    use super::{bg, id_of, text_of, BehaviorError};
    use serde_json::Value;

    fn column(rows: &[Value], key: &str) -> Vec<Option<String>> {
        rows.iter().map(|r| text_of(r, key)).collect()
    }
    pub async fn create_many(rows: &[Value]) -> Result<(), BehaviorError> {
        bg::create_many(column(rows, "email"), column(rows, "name")).await?;
        Ok(())
    }
    pub async fn upsert_many(rows: &[Value]) -> Result<(), BehaviorError> {
        bg::upsert_many(column(rows, "email"), column(rows, "name")).await?;
        Ok(())
    }
    pub async fn update_many(rows: &[Value]) -> Result<(), BehaviorError> {
        bg::update_many(rows.iter().map(id_of).collect(), column(rows, "name")).await?;
        Ok(())
    }
}
#[cfg(not(feature = "target_postgres"))]
mod batch {
    use super::{bg, id_of, text_of, BehaviorError};
    use serde_json::Value;

    pub async fn create_many(rows: &[Value]) -> Result<(), BehaviorError> {
        let record = |r| bg::CreateManyRecord {
            email: text_of(r, "email"),
            name: text_of(r, "name"),
        };
        bg::create_many(rows.iter().map(record).collect()).await?;
        Ok(())
    }
    pub async fn upsert_many(rows: &[Value]) -> Result<(), BehaviorError> {
        let record = |r| bg::UpsertManyRecord {
            email: text_of(r, "email"),
            name: text_of(r, "name"),
        };
        bg::upsert_many(rows.iter().map(record).collect()).await?;
        Ok(())
    }
    pub async fn update_many(rows: &[Value]) -> Result<(), BehaviorError> {
        let record = |r| bg::UpdateManyRecord {
            id: id_of(r),
            name: text_of(r, "name"),
        };
        bg::update_many(rows.iter().map(record).collect()).await?;
        Ok(())
    }
}

// The covered ops, in the order of the report.
const OPS: &[&str] = &[
    "findAll",
    "filterPaginateSort",
    "findFirst",
    "findUnique",
    "nestedFindAll",
    "nestedFindFirst",
    "nestedFindUnique",
    "nestedRelations",
    "compositeRelations",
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

fn main() {
    let one_thread = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio");
    one_thread.block_on(run());
}

async fn run() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("safety") {
        run_safety().await;
        return;
    }
    let reps: u64 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(300);
    let warmup: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(30);

    // The dialect is NOT an argument: the generated module is chosen at COMPILE time by the cargo
    // feature, so a runtime knob beside it could only ever disagree with the SQL that is already baked
    // in. `gen::TARGET` is that one source — it names the module, the DB to open and the CSV label.
    let dialect = gen::TARGET;
    let setup = load_setup(dialect);
    let ctx = open(&setup).await;
    // `LM_ONLY_OP=<name>[,…]` times only these ops — the rust twin of the go cell's knob, for isolating
    // ONE op at high reps when a per-op result has to be pinned down rather than surveyed (the #138
    // `findFirst` regression is 3µs on a 5µs op: 19 ops of noise around it hides it). Unset ⇒ every op,
    // and the CSV is byte-identical.
    let only: Option<Vec<String>> = std::env::var("LM_ONLY_OP")
        .ok()
        .map(|s| s.split(',').map(|n| n.trim().to_string()).collect());
    let selected: Vec<&str> = match &only {
        None => OPS.to_vec(),
        Some(names) => {
            let kept: Vec<&str> = OPS
                .iter()
                .copied()
                .filter(|o| names.iter().any(|n| n == o))
                .collect();
            if kept.is_empty() {
                eprintln!(
                    "FATAL: LM_ONLY_OP matched none of the {} covered ops",
                    OPS.len()
                );
                std::process::exit(1);
            }
            eprintln!(
                "  timing {} of the covered op(s): {}",
                kept.len(),
                kept.join(", ")
            );
            kept
        }
    };
    println!("cell,dialect,op,iter,us,rows");
    for op in selected {
        // Re-seed the fixture before each op, then run the whole warmup+timed loop.
        seed(&ctx, &setup).await;
        // One UN-TIMED probe measures the rows this op moves — the report's per-row denominator (#170).
        let (_stmts, rows) = probe(&ctx, &setup, op).await;
        for it in 0..warmup {
            run_op(&ctx, &setup, op, it + 1).await;
        }
        for it in 0..reps {
            // Unique iteration id: the probe took 0, so warmup/timed start at 1.
            let g = it + warmup + 1;
            let t = Instant::now();
            run_op(&ctx, &setup, op, g).await;
            let us = t.elapsed().as_micros();
            println!("native,{dialect},{op},{it},{us},{rows}");
        }
    }
}

// ── The safety + fairness proof: EVERY op's statement count AND the rows it moves. ────────────────
// Both come from the ONE `probe` pass over the runtime SQL seam (which sees the tx-control BEGIN/COMMIT
// too). Covering all 19 ops — not just the guarded ones — is what lets this cell's row yield be compared
// against every other language's, the fairness check #170 had no surface for.
async fn run_safety() {
    let dialect = gen::TARGET;
    let setup = load_setup(dialect);
    let ctx = open(&setup).await;
    // The guarded expectations: a relation op is 1 parent + 1 batched child PER LEVEL (N+1-free,
    // independent of the row count); a write is BEGIN + its statements + COMMIT, and a batch is ONE statement for
    // N records (the whole record set rides as its params).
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
        seed(&ctx, &setup).await; // clean fixture per op; off-seam, never counted
        let (stmts, rows) = probe(&ctx, &setup, op).await;
        let want = expected
            .iter()
            .find(|(name, _)| name == op)
            .map(|(_, n)| *n);
        let mark = match want {
            Some(n) if n != stmts => {
                println!("{op:<20}  {stmts:<10}  {rows:<6} STATEMENT-COUNT MISMATCH (want {n})");
                panic!("{op} statement-count regression: got {stmts}, expect {n}");
            }
            _ => "ok",
        };
        // The ONE format every cell prints, so `run-cells.sh` can hold the ten cells to the same
        // statements and rows per op instead of ten human tables being eyeballed.
        println!("proof,native,{dialect},{op},{stmts},{rows}");
        println!("{op:<20}  {stmts:<10}  {rows:<6} {mark}");
    }
}
