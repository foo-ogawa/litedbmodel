//! The generated side: each operation is the generated function, called as an application calls it: a call is one
//! request, and a write runs in a transaction.

use crate::behaviors as bench;
use crate::behaviors_mysql::nestedCreate;
use crate::layers::{text, user, Operation, Value};
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{ConfigDialect, DBConfig, DBConfigOptions, DBModel, TransactionOptions};
use std::hint::black_box;

// @implements BENCH-2
macro_rules! read_users {
    ($users:expr) => {
        nested!($users, |u| u.posts().unwrap(), |p| p.comments().unwrap())
    };
}
// @implements BENCH-2
macro_rules! read_tenants {
    ($users:expr) => {
        tenants!($users, |u| u.posts().unwrap(), |p| p.comments().unwrap())
    };
}

// @implements BENCH-2
pub fn operations(answers: &Value, host: &str) -> [Operation; 6] {
    let config = DBConfig {
        host: Some(host.to_string()),
        database: "bench".to_string(),
        user: Some("bench".to_string()),
        ..DBConfig::default()
    };
    DBModel::set_config(config, DBConfigOptions::default()).unwrap();
    let input = |op: &str| &answers["ops"][op]["input"];
    let email = text(&input("findUnique")["email"]);
    let created = user(input("create"));
    let records = input("createMany")["rows"].as_array().unwrap().iter();
    let rows: Vec<bench::NewUser> = records
        .map(user)
        .map(|(email, name)| bench::NewUser { email, name })
        .collect();
    [
        operation!(
            users,
            Middleware::run(|| bench::findUnique(email.clone())).unwrap()
        ),
        operation!(users, Middleware::run(bench::findAll).unwrap()),
        operation!(
            read_users,
            Middleware::run(|| {
                let users = bench::nestedRelations(100)?;
                for user in &users {
                    for post in user.posts()? {
                        black_box(post.comments()?);
                    }
                }
                Ok::<_, litedbmodel_runtime::BehaviorError>(users)
            })
            .unwrap()
        ),
        operation!(
            read_tenants,
            Middleware::run(|| {
                let users = bench::compositeRelations(100)?;
                for user in &users {
                    for post in user.posts()? {
                        black_box(post.comments()?);
                    }
                }
                Ok::<_, litedbmodel_runtime::BehaviorError>(users)
            })
            .unwrap()
        ),
        operation!(nothing, {
            let create = || bench::create(created.0.clone(), created.1.clone());
            Middleware::run(|| DBModel::transaction(create, TransactionOptions::default())).unwrap()
        }),
        operation!(nothing, {
            let create_many = || bench::createMany(rows.clone());
            Middleware::run(|| DBModel::transaction(create_many, TransactionOptions::default()))
                .unwrap()
        }),
    ]
}

/// On MySQL.
// @implements BENCH-2
pub fn nested_create(answers: &Value, port: u16) -> Operation {
    let config = DBConfig {
        driver: Some(ConfigDialect::Mysql),
        port: Some(port),
        database: "bench".to_string(),
        user: Some("bench".to_string()),
        ..DBConfig::default()
    };
    DBModel::set_config(config, DBConfigOptions::default()).unwrap();
    let input = &answers["ops"]["nestedCreate"]["input"];
    let ((email, name), title) = (user(input), text(&input["title"]));
    operation!(keys, {
        let create = || nestedCreate(email.clone(), name.clone(), title.clone());
        Middleware::run(|| DBModel::transaction(create, TransactionOptions::default())).unwrap()
    })
}
