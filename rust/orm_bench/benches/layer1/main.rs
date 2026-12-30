//! Layer 1: the generated functions over leaves that answer from memory. The generated file is compiled here with this
//! crate as its `litedbmodel_runtime`: [`generated`] is what it calls.

extern crate litedbmodel_runtime as runtime;
extern crate self as litedbmodel_runtime;

#[path = "flat.rs"]
#[allow(clippy::all)] // generated; linted as in src/gen/mod.rs
mod behaviors;
#[macro_use]
#[path = "../layers/mod.rs"]
#[allow(dead_code, unused_macros)] // the relations are of layer 2
mod layers;
mod gen;
mod hand;

use layers::{answers, measure, Value};
use runtime::generated::State;
use runtime::generated::{json_text, BehaviorError, Param};
use std::cell::RefCell;
use std::collections::HashMap;

/// The operations of benchmark/layers/flat.ts.
// @implements BENCH-2
const FLAT: [&str; 4] = ["findUnique", "findAll", "create", "createMany"];

/// The leaves: those that run a statement answer from memory, the others are the library's.
pub mod generated {
    pub use crate::Reader;
    pub use runtime::generated::{
        _CapGuard, _CastColumns, _ExecOptions, _PartItem, _StatementPart, first, BehaviorError,
        ErrorDetail, ErrorKind, Field, Param, State,
    };

    // @implements BENCH-2
    #[allow(clippy::too_many_arguments)]
    pub fn query<T>(
        sql: &str,
        params: Vec<Param>,
        _call: &str,
        _lead: &str,
        _at: i64,
        _params_at: i64,
        _opts: Option<_ExecOptions>,
        _fields: &'static [Field],
        read: fn(&Reader<'_>) -> Result<T, BehaviorError>,
    ) -> Result<Vec<T>, BehaviorError> {
        crate::read(sql, params, read)
    }

    // @implements BENCH-2
    pub fn writable(_call: &str, _db: Option<&str>) -> Result<i64, BehaviorError> {
        Ok(0)
    }

    // @implements BENCH-2
    pub fn write_sql(
        sql: &str,
        params: Vec<Param>,
        _call: &str,
        _lead: &str,
        _at: i64,
        _params_at: i64,
        _opts: Option<_ExecOptions>,
    ) -> Result<i64, BehaviorError> {
        crate::write(sql, params)
    }
}

// @implements BENCH-2
pub enum Cell {
    Null,
    Int(i64),
    Text(String),
}

/// A row, whose cells are read by position: a text is a copy of what is held, as a driver makes one of what it received.
// @implements BENCH-2
pub struct Reader<'a>(&'a [Cell]);

// @implements BENCH-2
impl Reader<'_> {
    // @implements BENCH-2
    pub fn int(&self, i: usize) -> Result<i64, State> {
        match &self.0[i] {
            Cell::Int(n) => Ok(*n),
            Cell::Null => Err(State::Null),
            Cell::Text(_) => Err(State::WrongType),
        }
    }
    // @implements BENCH-2
    pub fn text(&self, i: usize) -> Result<String, State> {
        match &self.0[i] {
            Cell::Text(s) => Ok(s.clone()),
            Cell::Null => Err(State::Null),
            Cell::Int(_) => Err(State::WrongType),
        }
    }
    // @implements BENCH-2
    pub fn describe(&self, i: usize) -> (String, String) {
        match &self.0[i] {
            Cell::Null => ("null".into(), "null".into()),
            Cell::Int(n) => ("number".into(), n.to_string()),
            Cell::Text(s) => ("string".into(), s.clone()),
        }
    }
}

// @implements BENCH-2
struct Answer {
    rows: Vec<Vec<Cell>>,
    affected: i64,
}

// @implements BENCH-2
thread_local! {
    static ANSWERS: RefCell<HashMap<String, Answer>> = RefCell::default();
    static SENT: RefCell<Vec<Param>> = const { RefCell::new(Vec::new()) };
}

// @implements BENCH-2
fn answered<R>(
    sql: &str,
    params: Vec<Param>,
    of: impl Fn(&Answer) -> Result<R, BehaviorError>,
) -> Result<R, BehaviorError> {
    SENT.set(params);
    ANSWERS.with_borrow(|answers| match answers.get(sql) {
        Some(answer) => of(answer),
        None => Err(BehaviorError::new("NO_ANSWER", sql)),
    })
}

/// A `T` of each row a statement reads.
// @implements BENCH-2
pub fn read<T>(
    sql: &str,
    params: Vec<Param>,
    of: impl Fn(&Reader<'_>) -> Result<T, BehaviorError>,
) -> Result<Vec<T>, BehaviorError> {
    answered(sql, params, |a| {
        a.rows.iter().map(|row| of(&Reader(row))).collect()
    })
}

// @implements BENCH-2
pub fn write(sql: &str, params: Vec<Param>) -> Result<i64, BehaviorError> {
    answered(sql, params, |a| Ok(a.affected))
}

// @implements BENCH-2
fn main() {
    let doc = answers();
    for op in FLAT {
        for s in doc["ops"][op]["statements"].as_array().unwrap() {
            let cell = |v: &Value| match v {
                Value::Null => Cell::Null,
                Value::String(s) => Cell::Text(s.clone()),
                n => Cell::Int(n.as_i64().unwrap()),
            };
            let row = |r: &Value| r.as_array().unwrap().iter().map(cell).collect();
            let answer = Answer {
                rows: s["rows"].as_array().unwrap().iter().map(row).collect(),
                affected: s["affected"].as_i64().unwrap(),
            };
            ANSWERS.with_borrow_mut(|a| a.insert(crate::layers::text(&s["sql"]), answer));
        }
    }
    let sent = || {
        let text = |p| json_text(p, "").unwrap();
        SENT.take()
            .into_iter()
            .map(text)
            .collect::<Vec<_>>()
            .join("\n")
    };
    measure(
        1,
        FLAT,
        gen::operations(&doc),
        hand::operations(&doc),
        |_, _| {},
        sent,
    );
}
