//! `loaded_many` copies NO row (#138) — measured, not asserted in prose.
//!
//! The relation leaf runs once per relation LEVEL over every row of that level, so anything it allocates per row is
//! multiplied by the whole result set. A copy of a row cannot be seen by a behavioural test, because the graph is the same.
//! It is pinned HERE by what it costs: widen the rows (more columns, longer text), hold everything else, and the leaf must
//! allocate the SAME, in number and in bytes. A copy scales with the width of a row; a move does not.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use litedbmodel_runtime::generated::{_Pair, loaded_many, Key, RowGroup, RowKeys, WithRelations};

// @implements GEN-17
static COUNT: AtomicUsize = AtomicUsize::new(0);
// @implements GEN-17
static BYTES: AtomicUsize = AtomicUsize::new(0);

// @implements GEN-17
struct Counting;

// @implements GEN-17
unsafe impl GlobalAlloc for Counting {
    // @implements GEN-17
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        COUNT.fetch_add(1, Relaxed);
        BYTES.fetch_add(layout.size(), Relaxed);
        unsafe { System.alloc(layout) }
    }
    // @implements GEN-17
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

// @implements GEN-17
#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// A row: its columns, each a text.
// @implements GEN-17
type Row = Vec<String>;

/// A parent: its key, and what it shares.
// @implements GEN-17
struct Parent(i64, RowGroup);
// @implements GEN-17
impl WithRelations for Parent {
    // @implements GEN-17
    fn _row_group(&mut self) -> &mut RowGroup {
        &mut self.1
    }
    // @implements GEN-17
    fn _relation_keys(&self, keys: &mut RowKeys) {
        keys.int(0, Some(self.0));
    }
}

/// What `call` allocates: (number, bytes).
// @implements GEN-17
fn allocated<T>(call: impl FnOnce() -> T) -> (usize, usize) {
    let before = (COUNT.load(Relaxed), BYTES.load(Relaxed));
    let _made = call();
    let after = (COUNT.load(Relaxed), BYTES.load(Relaxed));
    (after.0 - before.0, after.1 - before.1)
}

/// What one call allocates for 50 parents and `children`, whose key is that of `own`: (number, bytes).
// @implements GEN-17
fn of_children<K: Key>(children: usize, own: impl Fn(usize) -> K) -> (usize, usize) {
    let parents: Vec<Parent> = (0..50).map(|i| Parent(i, RowGroup::default())).collect();
    let keys: Vec<Option<K>> = (0..children).map(|i| Some(own(i % 50))).collect();
    allocated(|| loaded_many(parents, "children", vec![0u8; children], &keys).unwrap())
}

/// What one call allocates, for 50 parents of 10 children each, and what a copy of the children does.
// @implements GEN-17
fn cost(columns: usize, length: usize) -> [(usize, usize); 2] {
    let children: Vec<Row> = (0..500)
        .map(|_| vec!["x".repeat(length); columns])
        .collect();
    let parents: Vec<Parent> = (0..50).map(|i| Parent(i, RowGroup::default())).collect();
    let own: Vec<Option<i64>> = (0..500).map(|i| Some(i % 50)).collect();
    let copied = allocated(|| children.clone());
    [
        allocated(|| loaded_many(parents, "children", children, &own).unwrap()),
        copied,
    ]
}

// One test, so that nothing else of this file allocates while it counts.
// @verifies GEN-17, REL-1
#[test]
fn loaded_many_copies_no_row() {
    let [narrow, _] = cost(2, 4);
    let [wide, copied] = cost(40, 400);
    assert_eq!(wide, narrow, "a row is copied");
    // The instrument sees a copy where there is one.
    assert!(copied.1 > narrow.1 * 10);

    let three = |i: usize| _Pair {
        a: i as i64,
        b: _Pair {
            a: format!("k{i}"),
            b: true,
        },
    };
    // The list of a parent grows by doubling, so 16 times the children are 4 allocations more for each of the 50.
    let few = [
        of_children(800, |i| i as i64),
        of_children(800, |i| format!("k{i}")),
        of_children(800, three),
    ];
    let many = [
        of_children(12800, |i| i as i64),
        of_children(12800, |i| format!("k{i}")),
        of_children(12800, three),
    ];
    for (few, many) in few.iter().zip(&many) {
        assert_eq!(many.0 - few.0, 50 * 4, "a child is allocated for");
    }
}
