//! The generated side: each operation is the generated function, called as an application calls it.

use crate::behaviors as bench;
use crate::layers::{text, user, Operation, Value};

// @implements BENCH-2
pub fn operations(answers: &Value) -> [Operation; 4] {
    let input = |op: &str| &answers["ops"][op]["input"];
    let email = text(&input("findUnique")["email"]);
    let created = user(input("create"));
    let records = input("createMany")["rows"].as_array().unwrap().iter();
    let rows: Vec<bench::NewUser> = records
        .map(user)
        .map(|(email, name)| bench::NewUser { email, name })
        .collect();
    [
        operation!(users, bench::findUnique(email.clone()).unwrap()),
        operation!(users, bench::findAll().unwrap()),
        operation!(
            nothing,
            bench::create(created.0.clone(), created.1.clone()).unwrap()
        ),
        operation!(nothing, bench::createMany(rows.clone()).unwrap()),
    ]
}
