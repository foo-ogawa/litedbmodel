//! Layer 2: the generated functions on the runtime's PostgreSQL and MySQL drivers, and the `postgres` and `sqlx` crates,
//! connected to servers that answer from memory.

#[path = "../../src/gen/postgres.rs"]
#[allow(clippy::all)] // generated; linted as in src/gen/mod.rs
mod behaviors;
#[macro_use]
#[path = "../layers/mod.rs"]
mod layers;
mod gen;
mod hand;
mod server;

use layers::{answers, measure, OPS};

// @implements BENCH-2
fn main() {
    let doc = answers();
    let dir = std::env::temp_dir().join(format!("orm_bench_layers.{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let host = dir.to_str().unwrap();
    let sent = server::serve(&doc, host);
    measure(
        2,
        OPS,
        gen::operations(&doc, host),
        hand::operations(&doc, host),
        |_, _| {},
        || format!("{:?}", sent.lock().unwrap()),
    );
    std::fs::remove_dir_all(&dir).unwrap();
}
