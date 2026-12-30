//! The hand-written side: the same statements, results and checks, over the rows a leaf gives.

use crate::layers::types::*;
use crate::layers::{text, texts, user, Operation, Value};
use crate::{read, write, Reader};
use runtime::generated::{BehaviorError, State};

// @implements BENCH-2
type Result<T> = std::result::Result<T, BehaviorError>;

/// The value of column `i`, which may be NULL.
// @implements BENCH-2
fn opt<T>(i: usize, cell: std::result::Result<T, State>) -> Result<Option<T>> {
    match cell {
        Ok(v) => Ok(Some(v)),
        Err(State::Null) => Ok(None),
        Err(_) => Err(BehaviorError::new("TYPE_MISMATCH", format!("column {i}"))),
    }
}

/// The value of column `i`, which may not.
// @implements BENCH-2
fn int(r: &Reader<'_>, i: usize) -> Result<i64> {
    opt(i, r.int(i))?.ok_or_else(|| BehaviorError::new("TYPE_MISMATCH", format!("column {i}")))
}

// @implements BENCH-2
fn text_of(r: &Reader<'_>, i: usize) -> Result<Option<String>> {
    opt(i, r.text(i))
}

// The fields are written, and so read, in the order of the columns.
// @implements BENCH-2
fn user_of(r: &Reader<'_>) -> Result<User> {
    Ok(User {
        id: int(r, 0)?,
        email: text_of(r, 1)?,
        name: text_of(r, 2)?,
    })
}

// @implements BENCH-2
pub fn operations(answers: &Value) -> [Operation; 4] {
    let input = |op: &str| &answers["ops"][op]["input"];
    let sql = |op: &str| texts(answers, op);
    let (find_unique, find_all, create, create_many) = (
        sql("findUnique")[0],
        sql("findAll")[0],
        sql("create")[0],
        sql("createMany")[0],
    );
    let email = text(&input("findUnique")["email"]);
    let created = user(input("create"));
    let records = input("createMany")["rows"].as_array().unwrap().iter();
    let new_users: Vec<(String, String)> = records.map(user).collect();
    [
        operation!(users, {
            let users = read(find_unique, vec![email.clone().into()], user_of).unwrap();
            users.into_iter().next()
        }),
        operation!(users, read(find_all, vec![], user_of).unwrap()),
        operation!(nothing, {
            let params = vec![created.0.clone().into(), created.1.clone().into()];
            write(create, params).map(drop).unwrap()
        }),
        operation!(nothing, {
            let (emails, names): (Vec<_>, Vec<_>) = new_users.clone().into_iter().unzip();
            let params = vec![emails.into(), names.into()];
            write(create_many, params).map(drop).unwrap()
        }),
    ]
}
