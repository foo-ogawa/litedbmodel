//! The Rust cell of the bench of many rows (benchmark/many/run.sh), against PostgreSQL.
//!
//! - `many check <rows>`
//! - `many time <side> <op> <rows> <set> <reps>`: `rust,<side>,<op>,<rows>,<set>,<us>,<bytes>,<allocs>,`
//! - `many peak <side> <op> <rows>`: `rust,<side>,<op>,<rows>,<the most memory of the process, kB>`
//!
//! `gen` is generated for a run (benchmark/many/gen.ts) and not committed.

#[path = "gen/rows.rs"]
#[allow(clippy::all)]
#[rustfmt::skip]
mod gen;

use gen::{Narrow, Wide};
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{DBConfig, DBConfigOptions, DBModel};
use orm_bench_common::postgres_conn;
use postgres::{Client, Config, Error, NoTls, Row, Statement};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::RefCell;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Instant;

// @implements BENCH-1
struct Counting;
// @implements BENCH-1
static ALLOCATIONS: AtomicU64 = AtomicU64::new(0);
// @implements BENCH-1
static BYTES: AtomicU64 = AtomicU64::new(0);
// @implements BENCH-1
fn counted(bytes: usize) {
    ALLOCATIONS.fetch_add(1, Relaxed);
    BYTES.fetch_add(bytes as u64, Relaxed);
}
// @implements BENCH-1
unsafe impl GlobalAlloc for Counting {
    // @implements BENCH-1
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        counted(layout.size());
        System.alloc(layout)
    }
    // @implements BENCH-1
    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        System.dealloc(at, layout)
    }
    // @implements BENCH-1
    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        counted(size);
        System.realloc(at, layout, size)
    }
}
// @implements BENCH-1
#[global_allocator]
static ALLOCATOR: Counting = Counting;

// @implements BENCH-1
fn narrow_of(r: &Row) -> Result<Narrow, Error> {
    Ok(Narrow {
        id: r.try_get::<_, i32>(0)?.into(),
        group_id: r.try_get::<_, Option<i32>>(1)?.map(i64::from),
        title: r.try_get(2)?,
        note: r.try_get(3)?,
    })
}
// @implements BENCH-1
fn wide_of(r: &Row) -> Result<Wide, Error> {
    let amount: Option<rust_decimal::Decimal> = r.try_get(6)?;
    let at: Option<chrono::NaiveDateTime> = r.try_get(9)?;
    Ok(Wide {
        id: r.try_get::<_, i32>(0)?.into(),
        group_id: r.try_get::<_, Option<i32>>(1)?.map(i64::from),
        title: r.try_get(2)?,
        note: r.try_get(3)?,
        big: r.try_get(4)?,
        body: r.try_get(5)?,
        amount: amount.map(|n| n.to_string()),
        score: r.try_get(7)?,
        flag: r.try_get(8)?,
        at: at.map(|t| t.format("%Y-%m-%d %H:%M:%S").to_string()),
    })
}

// @implements BENCH-1
enum Rows {
    Narrow(Vec<Narrow>),
    Wide(Vec<Wide>),
}

// @implements BENCH-1
struct Hand {
    client: RefCell<Client>,
    narrow: Statement,
    wide: Statement,
}
// @implements BENCH-1
impl Hand {
    // @implements BENCH-1
    fn open() -> Result<Self, Error> {
        let columns = "id, group_id, title, note";
        let read =
            |more: &str| format!("SELECT {columns}{more} FROM rows_bench ORDER BY id ASC LIMIT $1");
        let mut client = Client::connect(&postgres_conn(), NoTls)?;
        Ok(Hand {
            narrow: client.prepare(&read(""))?,
            wide: client.prepare(&read(", big, body, amount, score, flag, at"))?,
            client: RefCell::new(client),
        })
    }
    // @implements BENCH-1
    fn rows<T>(
        &self,
        sql: &Statement,
        n: i64,
        of: fn(&Row) -> Result<T, Error>,
    ) -> Result<Vec<T>, Error> {
        let rows = self.client.borrow_mut().query(sql, &[&n])?;
        rows.iter().map(of).collect()
    }
}

// @implements BENCH-1
fn read(hand: &Hand, side: &str, op: &str, n: i64) -> Rows {
    match (side, op) {
        ("generated", "narrow") => Rows::Narrow(Middleware::run(|| gen::narrow(n)).unwrap()),
        ("generated", "wide") => Rows::Wide(Middleware::run(|| gen::wide(n)).unwrap()),
        ("hand", "narrow") => Rows::Narrow(hand.rows(&hand.narrow, n, narrow_of).unwrap()),
        ("hand", "wide") => Rows::Wide(hand.rows(&hand.wide, n, wide_of).unwrap()),
        other => panic!("no side or operation {other:?}"),
    }
}

/// The rows as text, to compare.
// @implements BENCH-1
fn text(rows: &Rows) -> Vec<String> {
    match rows {
        Rows::Narrow(rows) => {
            let of = |r: &Narrow| format!("{:?}", (r.id, r.group_id, &r.title, &r.note));
            rows.iter().map(of).collect()
        }
        Rows::Wide(rows) => {
            let of = |r: &Wide| {
                let first = (r.id, r.group_id, &r.title, &r.note, r.big);
                format!(
                    "{first:?} {:?}",
                    (&r.body, &r.amount, r.score, r.flag, &r.at)
                )
            };
            rows.iter().map(of).collect()
        }
    }
}

// @implements BENCH-1
fn main() {
    let args: Vec<String> = std::env::args().filter(|a| a != "--bench").collect();
    let args: Vec<&str> = args.iter().skip(1).map(String::as_str).collect();
    let number = |text: &str| -> i64 { text.parse().expect("a number") };
    let at: Config = postgres_conn()
        .parse()
        .expect("the server of the TEST_DB_* variables");
    let host = match &at.get_hosts()[0] {
        postgres::config::Host::Tcp(host) => host.clone(),
        other => panic!("a host of TCP, not {other:?}"),
    };
    DBModel::set_config(
        DBConfig {
            host: Some(host),
            port: at.get_ports().first().copied(),
            database: at.get_dbname().expect("a database").to_string(),
            user: at.get_user().map(str::to_string),
            password: at
                .get_password()
                .map(|p| String::from_utf8_lossy(p).to_string()),
            ..DBConfig::default()
        },
        DBConfigOptions::default(),
    )
    .unwrap();
    let hand = Hand::open().unwrap();
    match args[..] {
        ["check", rows] => {
            for op in ["narrow", "wide"] {
                let of = |side| text(&read(&hand, side, op, number(rows)));
                assert!(
                    of("generated") == of("hand"),
                    "{op}: other rows than the hand-written function"
                );
                println!(
                    "postgres generated {op}: {rows} rows, those of the hand-written function"
                );
            }
        }
        ["peak", side, op, rows] => {
            for _ in 0..20 {
                std::hint::black_box(read(&hand, side, op, number(rows)));
            }
            let status = std::fs::read_to_string("/proc/self/status").unwrap();
            let peak = status.lines().find(|l| l.starts_with("VmHWM")).unwrap();
            println!(
                "rust,{side},{op},{rows},{}",
                peak.split_whitespace().nth(1).unwrap()
            );
        }
        ["time", side, op, rows, set, reps] => {
            let (rows, reps) = (number(rows), number(reps) as usize);
            for _ in 0..reps {
                std::hint::black_box(read(&hand, side, op, rows));
            }
            let (allocations, bytes) = (ALLOCATIONS.load(Relaxed), BYTES.load(Relaxed));
            let mut us = Vec::with_capacity(reps);
            for _ in 0..reps {
                let start = Instant::now();
                std::hint::black_box(read(&hand, side, op, rows));
                us.push(start.elapsed().as_nanos() as f64 / 1e3);
            }
            let per = |all: &AtomicU64, before: u64| (all.load(Relaxed) - before) / reps as u64;
            let (allocations, bytes) = (per(&ALLOCATIONS, allocations), per(&BYTES, bytes));
            us.sort_by(f64::total_cmp);
            println!(
                "rust,{side},{op},{rows},{set},{:.1},{bytes},{allocations},",
                us[reps / 2]
            );
        }
        _ => panic!("usage: many check|time|peak …"),
    }
}
