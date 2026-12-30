//! What both cells use: the answers of `benchmark/layers/.rows.json`, a counting allocator, and the measurement.

pub mod types;

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

pub use serde_json::Value;

/// `.rows.json`, whose operations are `ops`.
// @implements BENCH-2
pub fn answers() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../benchmark/layers/.rows.json"
    );
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{path}: {e}"))
}

/// The statements of an operation, as the generated code has them.
// @implements BENCH-2
pub fn texts(answers: &Value, op: &str) -> Vec<&'static str> {
    let statements = answers["ops"][op]["statements"].as_array().unwrap();
    statements
        .iter()
        .map(|s| &*text(&s["sql"]).leak())
        .collect()
}

// @implements BENCH-2
pub fn text(v: &Value) -> String {
    v.as_str().unwrap().to_string()
}

/// `(email, name)` of the input of an operation, or of a record of it.
// @implements BENCH-2
pub fn user(v: &Value) -> (String, String) {
    (text(&v["email"]), text(&v["name"]))
}

// @implements BENCH-2
struct Counting;
// @implements BENCH-2
static ALLOCS: AtomicU64 = AtomicU64::new(0);
// @implements BENCH-2
static BYTES: AtomicU64 = AtomicU64::new(0);

// @implements BENCH-2
unsafe impl GlobalAlloc for Counting {
    // @implements BENCH-2
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCS.fetch_add(1, Relaxed);
        BYTES.fetch_add(layout.size() as u64, Relaxed);
        System.alloc(layout)
    }
    // @implements BENCH-2
    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        System.dealloc(at, layout)
    }
    // @implements BENCH-2
    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        ALLOCS.fetch_add(1, Relaxed);
        BYTES.fetch_add(size as u64, Relaxed);
        System.realloc(at, layout, size)
    }
}

// @implements BENCH-2
#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// An operation: runs once, and writes what it gave as text where it is asked to.
// @implements BENCH-2
pub type Operation = Box<dyn FnMut(Option<&mut String>)>;

/// An [`Operation`] of an expression, and of the macro below that writes its value.
// @implements BENCH-2
macro_rules! operation {
    ($text:ident, $call:expr) => {
        Box::new(move |out: Option<&mut String>| {
            let value = $call;
            match out {
                Some(out) => *out = $text!(value),
                None => drop(std::hint::black_box(value)),
            }
        }) as $crate::layers::Operation
    };
}
// @implements BENCH-2
macro_rules! users {
    ($users:expr) => {
        $users
            .iter()
            .map(|u| format!("{:?}", (u.id, &u.email, &u.name)))
            .collect::<Vec<_>>()
            .join("\n")
    };
}
// @implements BENCH-2
macro_rules! nested {
    ($users:expr) => {
        nested!($users, |u| &u.posts, |p| &p.comments)
    };
    ($users:expr, |$u:ident| $posts:expr, |$p:ident| $comments:expr) => {{
        let mut out = String::new();
        for $u in &$users {
            out += &format!("{:?}\n", ($u.id, &$u.email, &$u.name));
            for $p in $posts {
                let columns = (
                    $p.id,
                    &$p.title,
                    &$p.content,
                    $p.published,
                    $p.author_id,
                    &$p.created_at,
                );
                out += &format!("  {columns:?}\n");
                for c in $comments {
                    out += &format!("    {:?}\n", (c.id, &c.body, c.post_id));
                }
            }
        }
        out
    }};
}
// @implements BENCH-2
macro_rules! tenants {
    ($users:expr) => {
        tenants!($users, |u| &u.posts, |p| &p.comments)
    };
    ($users:expr, |$u:ident| $posts:expr, |$p:ident| $comments:expr) => {{
        let mut out = String::new();
        for $u in &$users {
            out += &format!("{:?}\n", ($u.tenant_id, $u.user_id, &$u.name));
            for $p in $posts {
                out += &format!(
                    "  {:?}\n",
                    ($p.tenant_id, $p.post_id, $p.user_id, &$p.title)
                );
                for c in $comments {
                    out += &format!(
                        "    {:?}\n",
                        (c.tenant_id, c.comment_id, c.post_id, &c.body)
                    );
                }
            }
        }
        out
    }};
}
// @implements BENCH-2
macro_rules! nothing {
    ($unit:expr) => {
        format!("{:?}", $unit)
    };
}

/// The batches of calls that are timed; the median is reported.
// @implements BENCH-2
const ROUNDS: usize = 21;

// @implements BENCH-2
pub const OPS: [&str; 6] = [
    "findUnique",
    "findAll",
    "nestedRelations",
    "compositeRelations",
    "create",
    "createMany",
];

/// The CPU time of this thread, which every call runs on: the server of layer 2 has threads of its own, and the wait for
/// them is not what is compared.
// @implements BENCH-2
fn cpu_ns() -> u64 {
    let mut at = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    assert_eq!(
        unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut at) },
        0
    );
    at.tv_sec as u64 * 1_000_000_000 + at.tv_nsec as u64
}

/// Print `rust,<layer>,<op>,<side>,<ns>,<allocs>,<bytes>` of the operations `ops` of the two sides.
/// `ready(op, n)` makes ready what `n` calls of an operation take; `sent()` is the parameters of the last statement.
// @implements BENCH-2
pub fn measure<const N: usize>(
    layer: u8,
    ops: [&str; N],
    generated: [Operation; N],
    hand: [Operation; N],
    ready: impl Fn(&str, usize),
    sent: impl Fn() -> String,
) {
    let timed = |op: &str, call: &mut Operation, n: usize| {
        ready(op, n);
        let start = cpu_ns();
        for _ in 0..n {
            call(None);
        }
        (cpu_ns() - start) as f64 / n as f64
    };
    for ((op, generated), hand) in ops.into_iter().zip(generated).zip(hand) {
        let mut sides = [generated, hand];
        let [a, b] = sides.each_mut().map(|call| {
            let mut value = String::new();
            ready(op, 1);
            call(Some(&mut value));
            (value, sent())
        });
        assert!(a == b, "layer {layer} {op}: the two sides differ");
        let counts = sides.each_mut().map(|call| {
            let batch = |ns: f64| (10e6 / ns).clamp(1.0, 50_000.0) as usize;
            let n = batch(timed(op, call, 1));
            batch(timed(op, call, n))
        });
        let mut ns = [Vec::new(), Vec::new()];
        for _ in 0..ROUNDS {
            for s in 0..2 {
                ns[s].push(timed(op, &mut sides[s], counts[s]));
            }
        }
        for (s, side) in ["generated", "hand"].into_iter().enumerate() {
            ns[s].sort_by(f64::total_cmp);
            // Over many calls: the driver's buffers are refilled now and then.
            let calls = counts[s].min(1000);
            ready(op, calls);
            let before = (ALLOCS.load(Relaxed), BYTES.load(Relaxed));
            for _ in 0..calls {
                sides[s](None);
            }
            let after = (ALLOCS.load(Relaxed), BYTES.load(Relaxed));
            println!(
                "rust,{layer},{op},{side},{:.1},{},{}",
                ns[s][ROUNDS / 2],
                (after.0 - before.0) / calls as u64,
                (after.1 - before.1) / calls as u64
            );
        }
    }
}
