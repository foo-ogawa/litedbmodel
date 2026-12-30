//! MySQL has no RETURNING: a write that returns the primary keys of its rows carries what gives them
//! ([`WrittenKeys`], made where the statement is), and the sqlx driver (`src/livedb.rs` `my_returning`) runs it.
//! The answer must be EXACTLY the keys of the rows the write wrote — the rows PG / SQLite native RETURNING
//! returns — and the write fails where the rows read are not as many as it wrote. Each statement and plan
//! below is the TS compiler's own mysql output, run through the shipped `MysqlDriver` in a transaction, as
//! the `writeReturningSQL` leaf runs it.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use std::borrow::Cow;

use litedbmodel_runtime::generated::BehaviorError;
use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::internal::{execute_sql, WireList, WireRow, WireValue};
use litedbmodel_runtime::internal::{
    seam_execute, KeyRead, ReadSpec, StatementIntent, WrittenKeys,
};
use litedbmodel_runtime::internal::{transaction, TxDialect};
use litedbmodel_runtime::{
    for_driver, raw_execute, with_ambient_context, with_ambient_transaction, Driver,
    IsolationLevel, MysqlDriver, SqlFailure, TransactionOptions, Value,
};

// @implements CRUD-4
const GATE: &str = "LITEDBMODEL_TX_ISOLATION";

/// A table name unique to this run AND test (the tests of one binary run in parallel).
// @implements CRUD-4
fn tbl(tag: &str) -> String {
    format!("scp_myret_rs_{tag}_{}", std::process::id())
}

// @implements CRUD-4
fn driver() -> MysqlDriver {
    common::require_live_db(GATE);
    MysqlDriver::connect(&common::mysql_url()).expect("mysql connect")
}

// @implements CRUD-4
fn table(d: &MysqlDriver, t: &str, ddl: &str, seed: &[String]) {
    let mut stmts = vec![
        format!("DROP TABLE IF EXISTS {t}"),
        format!("CREATE TABLE {t} {ddl}"),
    ];
    stmts.extend(seed.iter().cloned());
    d.exec_ddl(&stmts).expect("mysql table");
}

/// One row as `column=value` cells (NULL ⇒ `<nil>`), in column order.
// @implements CRUD-4
fn cells(v: &WireValue) -> Vec<String> {
    let WireValue::Row(r) = v else {
        panic!("not a row")
    };
    r.entries
        .iter()
        .map(|(k, v)| {
            let s = match v {
                WireValue::Str(s) => s.to_string(),
                WireValue::Int(n) => n.to_string(),
                WireValue::Float(f) => f.to_string(),
                WireValue::Bool(b) => b.to_string(),
                WireValue::Null => "<nil>".to_string(),
                _ => "[composite]".to_string(),
            };
            format!("{k}={s}")
        })
        .collect()
}

// @implements CRUD-4
fn rows(d: &MysqlDriver, sql: &str, params: &[Value]) -> Result<Vec<Vec<String>>, SqlFailure> {
    Ok(d.prepare(sql).all(params)?.iter().map(cells).collect())
}

/// The write `sql` whose rows' keys `keys` gives, in a transaction of its own (COMMIT; ROLLBACK when it fails).
// @implements CRUD-4-1
fn written(
    d: &MysqlDriver,
    sql: &str,
    params: &[Value],
    keys: &WrittenKeys,
) -> Result<Vec<Vec<String>>, SqlFailure> {
    let mut tx = d.begin_tx()?;
    match tx.execute_read(sql, params, Some(&spec(keys))) {
        Ok(got) => {
            tx.commit()?;
            Ok(got.iter().map(cells).collect())
        }
        Err(e) => {
            let _ = tx.rollback();
            Err(e)
        }
    }
}

/// The spec of a statement that gives the primary keys of a write's rows by `keys`.
// @implements CRUD-4-1
fn spec(keys: &WrittenKeys) -> ReadSpec {
    ReadSpec {
        each: None,
        returning: Some(keys.clone()),
        binary: Vec::new(),
        numbers: &[],
    }
}

// @implements CRUD-4-1
fn read(sql: &str, params: Vec<Value>) -> Option<KeyRead> {
    Some(KeyRead {
        sql: sql.to_string(),
        params,
    })
}

/// update / updateMany / delete: read, and the rows locked, before the write (mysql-returning.ts `whereKeys`).
// @implements CRUD-4-1
fn before(sql: &str, params: Vec<Value>, counted: bool) -> WrittenKeys {
    WrittenKeys {
        before: read(sql, params),
        counted,
        ..WrittenKeys::default()
    }
}

/// An upsert by a key that is not the primary key: read after the write, by that key.
// @implements CRUD-4-1
fn after(sql: &str, params: Vec<Value>) -> WrittenKeys {
    WrittenKeys {
        after: read(sql, params),
        ..WrittenKeys::default()
    }
}

/// createMany with AUTO_INCREMENT: the ids from the insert id up, read in the view the anchor fixed.
// @implements CRUD-4-1
fn from_insert_id(t: &str) -> WrittenKeys {
    WrittenKeys {
        after: read(
            &format!("SELECT id FROM {t} WHERE id >= ? ORDER BY id"),
            vec![],
        ),
        anchor_sql: format!("SELECT 1 FROM {t} LIMIT 1"),
        counted: true,
        ..WrittenKeys::default()
    }
}

/// One record whose key MySQL makes: the insert id.
// @implements CRUD-4-1
fn insert_id(skips_duplicate: bool) -> WrittenKeys {
    WrittenKeys {
        id_column: "id".to_string(),
        skips_duplicate,
        ..WrittenKeys::default()
    }
}

// @implements CRUD-4
fn s(v: &str) -> Value {
    Value::Str(v.to_string())
}

// @implements CRUD-4-1
fn row(cells: &[&str]) -> Vec<String> {
    cells.iter().map(|c| c.to_string()).collect()
}

/// #358 — a composite key is matched on EVERY column, never the first alone.
// @verifies CRUD-4
#[test]
fn mysql_returning_composite_key() {
    let d = driver();
    let t = tbl("ck");
    let ddl = "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email, tenant_id))";
    let victim = vec![format!(
        "INSERT INTO {t} (email, tenant_id, name) VALUES ('a@x', 2, 'victim')"
    )];
    let ours =
        |email: &str| format!("SELECT id FROM {t} WHERE email = '{email}' AND tenant_id = 1");

    table(&d, &t, ddl, &victim);
    let got = written(&d, &format!("INSERT INTO {t} (email, name, tenant_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name), tenant_id = VALUES(tenant_id)"), &[s("a@x"), s("mine"), Value::Int(1)], &after(&format!("SELECT id FROM {t} WHERE email = ? AND tenant_id = ? ORDER BY id"), vec![s("a@x"), Value::Int(1)])).expect("upsert");
    assert_eq!(got, rows(&d, &ours("a@x"), &[]).unwrap(), "upsert");
    assert_eq!(got, [row(&["id=2"])], "upsert: not the victim's row");

    // The keys of a list are read by the JSON of its records, every key column.
    let by_records = after(&format!("SELECT id FROM {t} WHERE (email, tenant_id) IN (SELECT JSON_UNQUOTE(v.email), v.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', tenant_id DECIMAL(65,30) PATH '$.tenant_id')) AS v) ORDER BY id"), vec![s(r#"[{"email":"a@x","tenant_id":1},{"email":"b@x","tenant_id":1}]"#)]);
    // A multi-row VALUES upsert: every row's key tuple, never the first row's alone.
    table(&d, &t, ddl, &victim);
    let got = written(&d, &format!("INSERT INTO {t} (email, name, tenant_id) VALUES (?, ?, ?), (?, ?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name), tenant_id = VALUES(tenant_id)"), &[s("a@x"), s("mine"), Value::Int(1), s("b@x"), s("mine"), Value::Int(1)], &by_records).expect("multi-row upsert");
    let mut both = rows(&d, &ours("a@x"), &[]).unwrap();
    both.extend(rows(&d, &ours("b@x"), &[]).unwrap());
    assert_eq!(got, both, "multi-row upsert");
    assert_eq!(got.len(), 2, "multi-row upsert");

    table(&d, &t, ddl, &victim);
    let got = written(&d, &format!("INSERT INTO {t} (email, name, tenant_id) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name), jt.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name', tenant_id BIGINT PATH '$.tenant_id')) jt ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name), tenant_id = VALUES(tenant_id)"), &[s(r#"[{"email":"a@x","name":"mine","tenant_id":1}]"#)], &after(&format!("SELECT id FROM {t} WHERE (email, tenant_id) IN (SELECT JSON_UNQUOTE(v.email), v.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', tenant_id DECIMAL(65,30) PATH '$.tenant_id')) AS v) ORDER BY id"), vec![s(r#"[{"email":"a@x","name":"mine","tenant_id":1}]"#)])).expect("upsertMany");
    assert_eq!(got, [row(&["id=2"])], "upsertMany");

    // ON u.id = … AND u.tenant_id = …: the victim shares the FIRST key column (id) only.
    table(
        &d,
        &t,
        "(tenant_id INT NOT NULL, id INT NOT NULL, name VARCHAR(64), PRIMARY KEY (tenant_id, id))",
        &[format!(
            "INSERT INTO {t} (tenant_id, id, name) VALUES (2, 7, 'victim')"
        )],
    );
    let payload = s(r#"[{"id":7,"tenant_id":1,"name":"hijack"}]"#);
    let got = written(&d, &format!("UPDATE {t} AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id BIGINT PATH '$.id', tenant_id BIGINT PATH '$.tenant_id', name JSON PATH '$.name')) AS v ON u.id = v.id AND u.tenant_id = v.tenant_id SET u.name = JSON_UNQUOTE(v.name)"), std::slice::from_ref(&payload), &before(&format!("SELECT DISTINCT u.tenant_id, u.id FROM {t} AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id BIGINT PATH '$.id', tenant_id BIGINT PATH '$.tenant_id')) AS v ON u.id = v.id AND u.tenant_id = v.tenant_id ORDER BY u.tenant_id, u.id FOR UPDATE OF u"), vec![payload.clone()], false)).expect("updateMany");
    assert_eq!(got, Vec::<Vec<String>>::new(), "updateMany");
    assert_eq!(
        rows(&d, &format!("SELECT name FROM {t}"), &[]).unwrap(),
        [row(&["name=victim"])],
        "updateMany wrote nothing"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// #359 — an insert-or-ignore returns only the row it inserted, never the conflicting row.
// @verifies CRUD-4, CRUD-5-1, CRUD-5
#[test]
fn mysql_returning_insert_ignore() {
    let d = driver();
    let t = tbl("ign");
    let none = Vec::<Vec<String>>::new();
    // A key the call gives is the answer of the generated code: the connection answers one row of no column.
    let inserted = vec![Vec::<String>::new()];
    let given = WrittenKeys {
        skips_duplicate: true,
        ..WrittenKeys::default()
    };

    // AUTO_INCREMENT key: inserted ⇔ no duplicate key.
    table(&d, &t, "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email))", &[format!("INSERT INTO {t} (email, name) VALUES ('a@x', 'victim')")]);
    let ignore_auto_inc = format!("INSERT INTO {t} (email, name) VALUES (?, ?)");
    assert_eq!(
        written(
            &d,
            &ignore_auto_inc,
            &[s("a@x"), s("mine")],
            &insert_id(true)
        )
        .expect("autoinc conflict"),
        none,
        "autoinc conflict"
    );
    assert_eq!(
        written(
            &d,
            &ignore_auto_inc,
            &[s("b@x"), s("mine")],
            &insert_id(true)
        )
        .expect("autoinc insert"),
        rows(&d, &format!("SELECT id FROM {t} WHERE email = 'b@x'"), &[]).unwrap(),
        "autoinc insert"
    );

    // Client-supplied key: sqlx always opens with CLIENT_FOUND_ROWS, under which a no-op conflict and
    // an insert both report 1 affected row — so it is decided by the duplicate key, never by that count.
    let client_ddl = "(code VARCHAR(16) PRIMARY KEY, owner VARCHAR(64))";
    let victim = vec![format!(
        "INSERT INTO {t} (code, owner) VALUES ('X1', 'victim')"
    )];
    table(&d, &t, client_ddl, &victim);
    let ignore_client = format!("INSERT INTO {t} (code, owner) VALUES (?, ?)");
    assert_eq!(
        written(&d, &ignore_client, &[s("X2"), s("mine")], &given).expect("client insert"),
        inserted,
        "client insert"
    );
    assert_eq!(
        written(&d, &ignore_client, &[s("X1"), s("mine")], &given).expect("client conflict"),
        none,
        "client conflict"
    );
    // A conflict on another unique key — the conflict key taken, or the PK taken — returns nothing.
    table(&d, &t, "(id VARCHAR(36) PRIMARY KEY, email VARCHAR(64) NOT NULL, owner VARCHAR(64), UNIQUE KEY uq (email))", &[format!("INSERT INTO {t} (id, email, owner) VALUES ('u-1', 'a@x', 'victim')")]);
    let ignore_unique = format!("INSERT INTO {t} (email, id, owner) VALUES (?, ?, ?)");
    assert_eq!(
        written(&d, &ignore_unique, &[s("a@x"), s("u-2"), s("mine")], &given)
            .expect("conflict key taken"),
        none,
        "conflict key taken"
    );
    assert_eq!(
        written(&d, &ignore_unique, &[s("b@x"), s("u-1"), s("mine")], &given).expect("PK taken"),
        none,
        "PK taken"
    );
    assert_eq!(
        written(&d, &ignore_unique, &[s("b@x"), s("u-3"), s("mine")], &given)
            .expect("unique insert"),
        inserted,
        "unique insert"
    );
    assert_eq!(
        rows(&d, &format!("SELECT id, owner FROM {t} ORDER BY id"), &[]).unwrap(),
        [
            row(&["id=u-1", "owner=victim"]),
            row(&["id=u-3", "owner=mine"])
        ],
        "the rows that are there are left as they were"
    );

    // READ COMMITTED: another session inserts the same key while ours is in flight — its row is never
    // returned. A BEFORE INSERT trigger parks OUR insert (owner 'mine') on a row another session
    // holds, so the other session's insert of the same key lands exactly between a lock and the write.
    insert_ignore_race(&d, &t, client_ddl, &ignore_client, &given);

    // A list on a client-supplied key skips no duplicate: the row that is there fails the write.
    table(&d, &t, client_ddl, &victim);
    let batch = format!("INSERT INTO {t} (code, owner) SELECT JSON_UNQUOTE(jt.code), JSON_UNQUOTE(jt.owner) FROM JSON_TABLE(?, '$[*]' COLUMNS(code JSON PATH '$.code', owner JSON PATH '$.owner')) jt");
    let err = written(
        &d,
        &batch,
        &[s(
            r#"[{"code":"X1","owner":"mine"},{"code":"X2","owner":"mine"}]"#,
        )],
        &WrittenKeys::default(),
    )
    .expect_err("a list with a row that is there must fail");
    assert!(
        format!("{err:?}").contains("Duplicate entry"),
        "batch: {err:?}"
    );
    assert_eq!(
        written(
            &d,
            &batch,
            &[s(r#"[{"code":"X3","owner":"mine"}]"#)],
            &WrittenKeys::default()
        )
        .expect("batch insert"),
        inserted,
        "batch insert"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// Poll the server until a thread runs a statement starting with `prefix`, then let it block.
// @implements CRUD-4
fn until_running(d: &MysqlDriver, prefix: &str) {
    for _ in 0..200 {
        let n = rows(
            d,
            "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE ?",
            &[s(&format!("{prefix}%"))],
        )
        .expect("processlist");
        if n[0][0] != "n=0" {
            std::thread::sleep(std::time::Duration::from_millis(300));
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    panic!("no thread ever ran '{prefix}…'");
}

/// #360 — a bulk INSERT returns its own ids, not the ids another session took between them.
// @verifies CRUD-4
#[test]
fn mysql_returning_bulk_auto_inc() {
    let d = driver();
    let t = tbl("bulk");
    let create_many = format!("INSERT INTO {t} (tenant_id, uk) SELECT jt.tenant_id, JSON_UNQUOTE(jt.uk) FROM JSON_TABLE(?, '$[*]' COLUMNS(tenant_id BIGINT PATH '$.tenant_id', uk JSON PATH '$.uk')) jt");
    let payload = r#"[{"tenant_id":1,"uk":"k1"},{"tenant_id":1,"uk":"k2"},{"tenant_id":1,"uk":"k3"},{"tenant_id":1,"uk":"k4"}]"#;
    let mine = format!("SELECT id FROM {t} WHERE tenant_id = 1 ORDER BY id");

    // A bounded two-connection schedule: the other session holds a gap lock the bulk insert must wait
    // on, inserts its own row (taking the next id) while the bulk insert is blocked mid-way, and commits.
    table(&d, &t, "(id INT AUTO_INCREMENT PRIMARY KEY, uk VARCHAR(32) NOT NULL, tenant_id INT NOT NULL, UNIQUE KEY uq (uk))", &[format!("INSERT INTO {t} (uk, tenant_id) VALUES ('seed', 0)")]);
    let other = driver();
    let mut tx = other.begin_tx().expect("other BEGIN");
    tx.execute(
        &format!("SELECT id FROM {t} WHERE uk = 'k3' FOR UPDATE"),
        &[],
    )
    .expect("gap lock");
    let (sql, json, keys) = (create_many.clone(), payload.to_string(), from_insert_id(&t));
    let mine_thread = std::thread::spawn(move || written(&driver(), &sql, &[s(&json)], &keys));
    until_running(&d, &format!("INSERT INTO {t} "));
    tx.run(
        &format!("INSERT INTO {t} (uk, tenant_id) VALUES ('zz', 2)"),
        &[],
    )
    .expect("foreign insert");
    tx.commit().expect("other COMMIT");
    let got = mine_thread
        .join()
        .expect("createMany thread")
        .expect("createMany");
    assert_eq!(got, rows(&d, &mine, &[]).unwrap(), "interleaved createMany");
    assert_eq!(got.len(), 4, "interleaved createMany");
    let order: Vec<String> = rows(&d, &format!("SELECT uk FROM {t} ORDER BY id"), &[])
        .expect("order")
        .into_iter()
        .map(|r| r[0].clone())
        .collect();
    assert_eq!(
        order,
        ["uk=seed", "uk=k1", "uk=zz", "uk=k2", "uk=k3", "uk=k4"],
        "the foreign row landed between the bulk insert's ids"
    );

    // A non-concurrent createMany keeps returning exactly its rows.
    table(
        &d,
        &t,
        "(id INT AUTO_INCREMENT PRIMARY KEY, uk VARCHAR(32) NOT NULL, tenant_id INT NOT NULL)",
        &[],
    );
    let got =
        written(&d, &create_many, &[s(payload)], &from_insert_id(&t)).expect("plain createMany");
    assert_eq!(
        got,
        [
            row(&["id=1"]),
            row(&["id=2"]),
            row(&["id=3"]),
            row(&["id=4"])
        ],
        "plain createMany"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// #361 — an UPDATE returns the keys of the rows it updated, keyed before the write.
// @verifies CRUD-4, CRUD-3-01
#[test]
fn mysql_returning_update_by_key() {
    let d = driver();
    let t = tbl("upd");
    table(
        &d,
        &t,
        "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)",
        &[format!(
            "INSERT INTO {t} (id, state) VALUES (1, 'open'), (2, 'open'), (3, 'done')"
        )],
    );
    // A state transition: the SET changes the WHERE column, so the WHERE no longer matches afterwards.
    let got = written(
        &d,
        &format!("UPDATE {t} SET state = ? WHERE state = ?"),
        &[s("claimed"), s("open")],
        &before(
            &format!("SELECT id FROM {t} WHERE state = ? ORDER BY id FOR UPDATE"),
            vec![s("open")],
            false,
        ),
    )
    .expect("state transition");
    assert_eq!(got, [row(&["id=1"]), row(&["id=2"])], "state transition");
    assert_eq!(
        rows(&d, &format!("SELECT id, state FROM {t} ORDER BY id"), &[]).unwrap(),
        [
            row(&["id=1", "state=claimed"]),
            row(&["id=2", "state=claimed"]),
            row(&["id=3", "state=done"])
        ],
        "state transition"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// An UPDATE that writes the values the rows already have returns the keys of the rows its WHERE names: they
/// are read before the write, whatever MySQL counts as changed.
// @verifies CRUD-4-1
#[test]
fn mysql_returning_update_with_the_same_values() {
    let d = driver();
    let t = tbl("same");
    table(
        &d,
        &t,
        "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)",
        &[format!(
            "INSERT INTO {t} (id, state) VALUES (1, 'claimed'), (2, 'claimed'), (3, 'done')"
        )],
    );
    let got = written(
        &d,
        &format!("UPDATE {t} SET state = ? WHERE state = ?"),
        &[s("claimed"), s("claimed")],
        &before(
            &format!("SELECT id FROM {t} WHERE state = ? ORDER BY id FOR UPDATE"),
            vec![s("claimed")],
            false,
        ),
    )
    .expect("same values");
    assert_eq!(got, [row(&["id=1"]), row(&["id=2"])], "same values");
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// A write reads what its keys are not known without: nothing where MySQL makes the key of one row, once
/// before an update, twice (the anchor, the read) after a list MySQL numbers.
// @verifies CRUD-4, CRUD-4-1
#[test]
fn mysql_returning_key_only() {
    let d = driver();
    let t = tbl("key");
    table(&d, &t, "(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL) AUTO_INCREMENT = 9007199254740993", &[]);
    let selects = |status: Vec<WireValue>| -> i64 {
        cells(&status[0])[1]
            .trim_start_matches("Value=")
            .parse()
            .expect("a count")
    };
    let update = before(
        &format!("SELECT id FROM {t} WHERE name = ? ORDER BY id FOR UPDATE"),
        vec![s("a")],
        false,
    );
    let mut tx = d.begin_tx().expect("BEGIN");
    for (what, sql, params, keys, want, count) in [
        (
            "create",
            format!("INSERT INTO {t} (name) VALUES (?)"),
            vec![s("a")],
            insert_id(false),
            vec![row(&["id=9007199254740993"])],
            0,
        ),
        (
            "create, two rows",
            format!("INSERT INTO {t} (name) VALUES (?), (?)"),
            vec![s("a"), s("b")],
            from_insert_id(&t),
            vec![row(&["id=9007199254740994"]), row(&["id=9007199254740995"])],
            2,
        ),
        (
            "create with its own id",
            format!("INSERT INTO {t} (id, name) VALUES (?, ?)"),
            vec![Value::Int(7), s("c")],
            insert_id(false),
            vec![row(&["id=7"])],
            0,
        ),
        (
            "update",
            format!("UPDATE {t} SET name = ? WHERE name = ?"),
            vec![s("z"), s("a")],
            update.clone(),
            vec![row(&["id=9007199254740993"]), row(&["id=9007199254740994"])],
            1,
        ),
        (
            "update of no row",
            format!("UPDATE {t} SET name = ? WHERE name = ?"),
            vec![s("z"), s("a")],
            update,
            vec![],
            1,
        ),
    ] {
        let status = "SHOW SESSION STATUS LIKE 'Com_select'";
        let before = selects(tx.execute(status, &[]).expect("status"));
        let got: Vec<Vec<String>> = tx
            .execute_read(&sql, &params, Some(&spec(&keys)))
            .expect(what)
            .iter()
            .map(cells)
            .collect();
        assert_eq!(got, want, "{what}");
        let after = selects(tx.execute(status, &[]).expect("status"));
        assert_eq!(after - before, count, "{what}");
    }
    tx.rollback().expect("ROLLBACK");
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// #362 — a DELETE returns the keys of only the rows it deleted.
// @verifies CRUD-4, CRUD-3-01
#[test]
fn mysql_returning_delete_locked() {
    let d = driver();
    let t = tbl("del");
    let delete = format!("DELETE FROM {t} WHERE id = ?");
    let keys = |id: i64| {
        before(
            &format!("SELECT id FROM {t} WHERE id = ? ORDER BY id FOR UPDATE"),
            vec![Value::Int(id)],
            true,
        )
    };
    table(
        &d,
        &t,
        "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)",
        &[format!(
            "INSERT INTO {t} (id, state) VALUES (8, 'open'), (5, 'open')"
        )],
    );
    // Another session deletes the row after OUR snapshot (taken by our first consistent read): a plain
    // pre-image still sees it.
    let mut tx = d.begin_tx().expect("BEGIN");
    tx.execute(&format!("SELECT COUNT(*) FROM {t}"), &[])
        .expect("snapshot");
    d.exec_ddl(&[format!("DELETE FROM {t} WHERE id = 8")])
        .expect("other delete");
    let got: Vec<Vec<String>> = tx
        .execute_read(&delete, &[Value::Int(8)], Some(&spec(&keys(8))))
        .expect("delete returning")
        .iter()
        .map(cells)
        .collect();
    assert_eq!(got, Vec::<Vec<String>>::new(), "deleted after our snapshot");
    tx.commit().expect("COMMIT");
    // A row it did delete is returned.
    assert_eq!(
        written(&d, &delete, &[Value::Int(5)], &keys(5)).expect("own delete"),
        [row(&["id=5"])],
        "own delete"
    );
    assert_eq!(
        rows(&d, &format!("SELECT id FROM {t}"), &[]).unwrap(),
        Vec::<Vec<String>>::new(),
        "own delete"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// #379 — a batch write's keys are compared the way the write compared them: through the write's own
/// JSON_TABLE declaration (`k BIGINT PATH`). Re-read as the JSON_UNQUOTE string, a BIGINT key compares as
/// DOUBLE, and past 2^53 every neighbouring key in the same double matches. Each key column is UNINDEXED, so
/// the read scans (an index lookup would compare exactly and hide it).
// @verifies CRUD-4
#[test]
fn mysql_returning_bigint_key() {
    let d = driver();
    let t = tbl("big");
    // Our two keys 2^60+1 / 2^60+14, among 38 other-tenant rows whose keys round to the same doubles.
    let seed = |ddl: &str, ours: bool| {
        let rows: Vec<String> = (1..=40)
            .filter(|i| ours || (*i != 1 && *i != 14))
            .map(|i| {
                let tenant = if i == 1 || i == 14 { 1 } else { 2 };
                format!("INSERT INTO {t} (k, tenant_id, name) VALUES (1152921504606846976 + {i}, {tenant}, 'theirs')")
            })
            .collect();
        table(&d, &t, ddl, &rows);
    };
    let big = s(
        r#"[{"k":1152921504606846977,"name":"mine","tenant_id":1},{"k":1152921504606846990,"name":"mine","tenant_id":1}]"#,
    );
    let mut failures: Vec<String> = Vec::new();
    let mut count = |what: &str, sql: String, keys: WrittenKeys, payload: &Value| match written(
        &d,
        &sql,
        std::slice::from_ref(payload),
        &keys,
    ) {
        Ok(got) if got.len() == 2 => {}
        Ok(got) => failures.push(format!(
            "{what}: returned {} rows, want the 2 it wrote",
            got.len()
        )),
        Err(e) => failures.push(format!("{what}: {e:?}")),
    };
    // updateMany reads its keys through the JSON_TABLE of the write, with the key column as the write
    // declares it.
    let update_many = |key: &str, on: &str, payload: &Value| {
        (
            format!("UPDATE {t} AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS({key}, name JSON PATH '$.name')) AS v ON {on} SET u.name = JSON_UNQUOTE(v.name)"),
            before(
                &format!("SELECT DISTINCT u.id FROM {t} AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS({key})) AS v ON {on} ORDER BY u.id FOR UPDATE OF u"),
                vec![payload.clone()],
                false,
            ),
        )
    };
    // upsertMany by a key that is not the primary key: read after the write, by that key of the records.
    let upsert_many = |read: &str, select: &str| {
        format!("INSERT INTO {t} (k, name, tenant_id) SELECT {read}, JSON_UNQUOTE(jt.name), jt.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS({select}, name JSON PATH '$.name', tenant_id BIGINT PATH '$.tenant_id')) jt ON DUPLICATE KEY UPDATE k = VALUES(k), name = VALUES(name), tenant_id = VALUES(tenant_id)")
    };

    let ddl = "(id INT AUTO_INCREMENT PRIMARY KEY, k BIGINT NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64))";
    seed(ddl, true);
    let (sql, keys) = update_many("k BIGINT PATH '$.k'", "u.k = v.k", &big);
    count("updateMany", sql, keys, &big);
    // #384: the write reads each key by its OWN rule — the JSON value (no declared type), a declared
    // numeric type, or unquoted text — so the read of the keys reads it with the write's own expression.
    seed(ddl, true);
    let (sql, keys) = update_many("k JSON PATH '$.k'", "u.k = v.k", &big);
    count("updateMany, no declared type", sql, keys, &big);
    seed(ddl, true);
    let (sql, keys) = update_many("k DECIMAL(65,30) PATH '$.k'", "u.k = v.k", &big);
    count("updateMany, declared BIGINT", sql, keys, &big);

    seed(ddl, false);
    let sql = upsert_many("jt.k", "k BIGINT PATH '$.k'");
    let keys = after(&format!("SELECT id FROM {t} WHERE (k) IN (SELECT v.k FROM JSON_TABLE(?, '$[*]' COLUMNS(k DECIMAL(65,30) PATH '$.k')) AS v) ORDER BY id"), vec![big.clone()]);
    count("upsertMany", sql, keys, &big);

    // A string (UUID) key the write reads as unquoted text.
    let uuid = |i: i32| format!("0b0d8a52-7a7e-4c43-9a8e-{i:012}");
    let seed_text = |ddl: &str, ours: bool| {
        let rows: Vec<String> = (1..=40)
            .filter(|i| ours || (*i != 1 && *i != 14))
            .map(|i| {
                let tenant = if i == 1 || i == 14 { 1 } else { 2 };
                format!(
                    "INSERT INTO {t} (k, tenant_id, name) VALUES ('{}', {tenant}, 'theirs')",
                    uuid(i)
                )
            })
            .collect();
        table(&d, &t, ddl, &rows);
    };
    let text = s(&format!(
        r#"[{{"k":"{}","name":"mine","tenant_id":1}},{{"k":"{}","name":"mine","tenant_id":1}}]"#,
        uuid(1),
        uuid(14)
    ));
    let text_ddl = "(id INT AUTO_INCREMENT PRIMARY KEY, k VARCHAR(36) NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64))";
    seed_text(text_ddl, true);
    let (sql, keys) = update_many("k JSON PATH '$.k'", "u.k = JSON_UNQUOTE(v.k)", &text);
    count("updateMany, UUID key", sql, keys, &text);
    seed_text(text_ddl, false);
    let sql = upsert_many("JSON_UNQUOTE(jt.k)", "k JSON PATH '$.k'");
    let keys = after(&format!("SELECT id FROM {t} WHERE (k) IN (SELECT JSON_UNQUOTE(v.k) FROM JSON_TABLE(?, '$[*]' COLUMNS(k JSON PATH '$.k')) AS v) ORDER BY id"), vec![text.clone()]);
    count("upsertMany, UUID key", sql, keys, &text);

    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Run the insert-or-ignore `ignore` (code, owner) for key K1 in a READ COMMITTED transaction while
/// another session inserts K1 — parked by a trigger until that other row is committed — and check that
/// the other session's row is never returned as ours.
// @implements CRUD-4, CRUD-5-1
fn insert_ignore_race(d: &MysqlDriver, t: &str, ddl: &str, ignore: &str, keys: &WrittenKeys) {
    use std::sync::mpsc;
    use std::sync::Mutex;

    let gate = format!("{t}_gate");
    table(d, t, ddl, &[]);
    d.exec_ddl(&[
        format!("DROP TABLE IF EXISTS {gate}"),
        format!("CREATE TABLE {gate} (id INT PRIMARY KEY)"),
        format!("INSERT INTO {gate} (id) VALUES (1)"),
    ])
    .expect("gate");
    // CREATE TRIGGER is refused over the prepared-statement protocol the driver speaks (1295), so it
    // goes over sqlx's text protocol on a connection of its own.
    let trigger = format!(
        "CREATE TRIGGER {t}_park BEFORE INSERT ON {t} FOR EACH ROW BEGIN \
         IF NEW.owner = 'mine' THEN SELECT id INTO @scp_park FROM {gate} WHERE id = 1 FOR UPDATE; END IF; END"
    );
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
        .block_on(async {
            use sqlx::Connection;
            let mut c = sqlx::MySqlConnection::connect(&common::mysql_url()).await?;
            sqlx::raw_sql(sqlx::AssertSqlSafe(trigger.as_str()))
                .execute(&mut c)
                .await?;
            c.close().await
        })
        .expect("trigger");

    // The holder: a transaction that locks the gate row until it is told to commit.
    let (locked_tx, locked_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let release_rx = Mutex::new(release_rx);
    let holder_gate = gate.clone();
    let holder = std::thread::spawn(move || {
        let hd = MysqlDriver::connect(&common::mysql_url()).expect("holder connect");
        let ctx = for_driver(&hd);
        transaction(
            &ctx,
            TxDialect::Mysql,
            &TransactionOptions::default(),
            |tx| {
                seam_execute(
                    tx,
                    &format!("SELECT id FROM {holder_gate} WHERE id = 1 FOR UPDATE"),
                    &[],
                    &StatementIntent::read(),
                )?;
                let _ = locked_tx.send(());
                let _ = release_rx.lock().unwrap().recv();
                Ok(())
            },
        )
        .expect("holder commits");
    });
    locked_rx.recv().expect("the gate row is locked");

    // Ours: the insert-or-ignore, in a READ COMMITTED transaction.
    let ours_sql = ignore.to_string();
    let keys = keys.clone();
    let ours = std::thread::spawn(move || {
        let intent = StatementIntent {
            write: true,
            db: None,
            read: Some(spec(&keys)),
        };
        let od = MysqlDriver::connect(&common::mysql_url()).expect("ours connect");
        let ctx = for_driver(&od);
        let options = TransactionOptions {
            isolation: Some(IsolationLevel::ReadCommitted),
            ..TransactionOptions::default()
        };
        transaction(&ctx, TxDialect::Mysql, &options, |tx| {
            seam_execute(tx, &ours_sql, &[s("K1"), s("mine")], &intent)
        })
        .map(|rows| rows.iter().map(cells).collect::<Vec<_>>())
    });

    // Ours is parked in its trigger, before its row: the other session inserts K1 and commits.
    let parked = (0..200).any(|_| {
        let n = d
            .prepare("SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT id INTO @scp_park %'")
            .all(&[])
            .expect("processlist");
        let found = cells(&n[0]) != vec!["n=0".to_string()];
        if !found {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        found
    });
    assert!(parked, "our insert never reached its trigger");
    std::thread::sleep(std::time::Duration::from_millis(300));
    d.prepare(&format!(
        "INSERT INTO {t} (code, owner) VALUES ('K1', 'victim')"
    ))
    .run(&[])
    .expect("the other session's insert");
    release_tx.send(()).expect("release the gate");
    holder.join().expect("holder");
    let got = ours.join().expect("ours").expect("our insert-or-ignore");
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {gate}")])
        .expect("drop gate");
    assert_eq!(got, Vec::<Vec<String>>::new(), "READ COMMITTED race");
}

// ── the `writeReturningSQL` leaf, given the `keys` record the generated code passes ─────────────────

// @implements CRUD-4-1
fn w(v: &str) -> WireValue {
    WireValue::Str(v.to_string().into())
}

// @implements CRUD-4-1
fn record(fields: Vec<(&'static str, WireValue)>) -> WireValue {
    WireValue::Row(WireRow {
        entries: fields
            .into_iter()
            .map(|(k, v)| (Cow::Borrowed(k), v))
            .collect(),
    })
}

// @implements CRUD-4-1
fn list(items: Vec<WireValue>) -> WireValue {
    WireValue::List(WireList { items })
}

/// A `_KeyRead` record.
// @implements CRUD-4-1
fn key_read(sql: &str, params: Vec<WireValue>, tail: &str) -> WireValue {
    record(vec![
        ("sql", w(sql)),
        ("params", list(params)),
        ("tail", w(tail)),
    ])
}

/// A `_WrittenKeys` record.
// @implements CRUD-4-1
fn keys_record(
    id_column: &str,
    before: WireValue,
    after: WireValue,
    anchor_sql: &str,
    counted: bool,
    skips_duplicate: bool,
) -> Option<WireRow> {
    match record(vec![
        ("idColumn", w(id_column)),
        ("before", before),
        ("after", after),
        ("anchorSql", w(anchor_sql)),
        ("counted", WireValue::Bool(counted)),
        ("skipsDuplicate", WireValue::Bool(skips_duplicate)),
        ("duplicates", WireValue::Null),
    ]) {
        WireValue::Row(r) => Some(r),
        _ => unreachable!(),
    }
}

/// The leaf's write, in a transaction, as the generated code calls it.
// @implements CRUD-4-1
fn leaf(
    d: &MysqlDriver,
    sql: &str,
    params: Vec<WireValue>,
    keys: Option<WireRow>,
    opts: Option<WireRow>,
) -> Result<Vec<Vec<String>>, litedbmodel_runtime::BehaviorError> {
    use litedbmodel_runtime::internal::write_returning_sql;
    use litedbmodel_runtime::{with_ambient_context, with_ambient_transaction};
    let ctx = for_driver(d);
    with_ambient_context(&ctx, || {
        with_ambient_transaction(&ctx, || {
            write_returning_sql(sql, params, keys, "Key.create", "", 0, 0, opts)
        })
    })
    .map(|got| got.iter().map(cells).collect())
}

/// The `writeReturningSQL` leaf runs the `keys` record it is given: the read before the write (with the
/// write's WHERE), the anchor, the write and a duplicate key it skips, the read after it, and the insert id.
// @verifies CRUD-4-1
#[test]
fn mysql_write_returning_sql_runs_its_keys() {
    let d = driver();
    let t = tbl("leafkey");
    table(
        &d,
        &t,
        "(id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(20) NOT NULL, UNIQUE KEY uq (name))",
        &[],
    );
    let ids = |names: &str| {
        rows(
            &d,
            &format!("SELECT id FROM {t} WHERE name IN ({names}) ORDER BY id"),
            &[],
        )
        .unwrap()
    };
    // A list MySQL numbers: the anchor, the write, the read after it from the insert id up.
    let got = leaf(
        &d,
        &format!("INSERT INTO {t} (name) VALUES (?), (?)"),
        vec![w("a"), w("b")],
        keys_record(
            "",
            WireValue::Null,
            key_read(
                &format!("SELECT id FROM {t} WHERE id >= ?"),
                vec![],
                " ORDER BY id",
            ),
            &format!("SELECT 1 FROM {t} LIMIT 1"),
            true,
            false,
        ),
        None,
    )
    .expect("createMany");
    assert_eq!(got, ids("'a', 'b'"), "createMany");
    assert_eq!(got.len(), 2, "createMany");

    // One record MySQL numbers: the insert id; a duplicate key it skips is no row.
    let create = |name: &str| {
        leaf(
            &d,
            &format!("INSERT INTO {t} (name) VALUES (?)"),
            vec![w(name)],
            keys_record("id", WireValue::Null, WireValue::Null, "", false, true),
            None,
        )
    };
    assert_eq!(create("c").expect("create"), ids("'c'"), "create");
    assert_eq!(
        create("c").expect("duplicate"),
        Vec::<Vec<String>>::new(),
        "duplicate"
    );

    // An update whose WHERE is a part of the statement: the read before it is `sql`, that part, then `tail`.
    let where_part = record(vec![
        ("lead", w(" WHERE ")),
        ("join", w(" AND ")),
        (
            "items",
            list(vec![record(vec![
                ("skipped", WireValue::Bool(false)),
                ("sql", w("name = ?")),
                ("params", list(vec![w("a")])),
            ])]),
        ),
        ("tail", w("")),
        ("tailParams", list(vec![])),
        ("needed", WireValue::Bool(false)),
    ]);
    let opts = match record(vec![
        ("db", WireValue::Null),
        ("parts", list(vec![where_part])),
        ("guard", WireValue::Null),
        ("cast", WireValue::Null),
    ]) {
        WireValue::Row(r) => Some(r),
        _ => unreachable!(),
    };
    let got = leaf(
        &d,
        &format!("UPDATE {t} SET name = ?"),
        vec![w("z")],
        keys_record(
            "",
            key_read(
                &format!("SELECT id FROM {t}"),
                vec![],
                " ORDER BY id FOR UPDATE",
            ),
            WireValue::Null,
            "",
            false,
            false,
        ),
        opts,
    )
    .expect("update");
    assert_eq!(got, ids("'z'"), "update");
    assert_eq!(got.len(), 1, "update: the row its WHERE names, alone");

    // Every key given: one row of no column.
    let got = leaf(
        &d,
        &format!("INSERT INTO {t} (id, name) VALUES (?, ?)"),
        vec![WireValue::Int(100), w("d")],
        keys_record("", WireValue::Null, WireValue::Null, "", false, false),
        None,
    )
    .expect("key given");
    assert_eq!(got, [Vec::<String>::new()], "key given");
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// One record of a table numbered by AUTO_INCREMENT: whether the call gives the column a value, NULL, 0 or
/// nothing, the insert id the leaf answers is the id the row was stored with.
// @verifies CRUD-4-1
#[test]
fn mysql_returning_insert_id_of_an_auto_increment_column() {
    let d = driver();
    let t = tbl("aiid");
    table(
        &d,
        &t,
        "(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(20) NOT NULL)",
        &[],
    );
    let with_id = format!("INSERT INTO {t} (id, name) VALUES (?, ?)");
    for (what, sql, params) in [
        (
            "a value",
            with_id.clone(),
            vec![WireValue::Int(7), w("value")],
        ),
        ("NULL", with_id.clone(), vec![WireValue::Null, w("null")]),
        ("0", with_id, vec![WireValue::Int(0), w("zero")]),
        (
            "nothing",
            format!("INSERT INTO {t} (name) VALUES (?)"),
            vec![w("nothing")],
        ),
    ] {
        let name = match params.last() {
            Some(WireValue::Str(n)) => n.to_string(),
            _ => unreachable!(),
        };
        let got = leaf(
            &d,
            &sql,
            params,
            keys_record("id", WireValue::Null, WireValue::Null, "", false, false),
            None,
        )
        .expect(what);
        let stored = rows(
            &d,
            &format!("SELECT id FROM {t} WHERE name = ?"),
            &[s(&name)],
        )
        .unwrap();
        assert_eq!(got, stored, "{what}");
        assert_eq!(got.len(), 1, "{what}");
    }
    assert_eq!(
        rows(&d, &format!("SELECT id FROM {t} WHERE name = 'value'"), &[]).unwrap(),
        [row(&["id=7"])],
        "the value given is the id"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// The application's own `DELETE … RETURNING` returns the rows it deleted; its other RETURNING goes to MySQL
/// as it is written, and MySQL refuses it.
// @verifies RAW-2-1
#[test]
fn mysql_raw_delete_returning_gives_the_rows_it_deleted() {
    let d = driver();
    let t = tbl("rawdel");
    table(
        &d,
        &t,
        "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant INT NOT NULL)",
        &[format!(
            "INSERT INTO {t} (email, tenant) VALUES ('a', 1), ('b', 1), ('c', 2)"
        )],
    );
    let ctx = for_driver(&d);
    let deleted = transaction(
        &ctx,
        TxDialect::Mysql,
        &TransactionOptions::default(),
        |tx| {
            raw_execute(
                tx,
                &format!("DELETE FROM {t} WHERE tenant = ? AND email <> ? RETURNING email, tenant"),
                &[Value::Int(1), s("x")],
                false,
            )
        },
    )
    .expect("delete returning");
    let got: Vec<(String, i64)> = deleted
        .rows
        .iter()
        .map(|r| (r.get("email").unwrap(), r.get("tenant").unwrap()))
        .collect();
    assert_eq!(got, [("a".to_string(), 1), ("b".to_string(), 1)]);
    assert_eq!(deleted.row_count, Some(2));
    assert_eq!(
        rows(&d, &format!("SELECT email FROM {t}"), &[]).unwrap(),
        [row(&["email=c"])]
    );
    let err = transaction(
        &ctx,
        TxDialect::Mysql,
        &TransactionOptions::default(),
        |tx| {
            raw_execute(
                tx,
                &format!("INSERT INTO {t} (email, tenant) VALUES (?, ?) RETURNING id"),
                &[s("x"), Value::Int(1)],
                false,
            )
        },
    )
    .err()
    .expect("an INSERT … RETURNING is refused by MySQL");
    assert!(err.message.contains("SQL syntax"), "{err:?}");
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// A middleware receives the application's own `DELETE … RETURNING` once, as it is written: the read before the
/// DELETE and the transaction they run in are the connection's.
// @verifies RAW-2-1
#[test]
fn mysql_raw_delete_returning_reaches_the_middleware_as_it_is_written() {
    use litedbmodel_runtime::{create_middleware, use_middleware, with_middleware_scope};
    let d = driver();
    let t = tbl("rawdelmw");
    table(
        &d,
        &t,
        "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL)",
        &[format!("INSERT INTO {t} (email) VALUES ('a'), ('b')")],
    );
    let ctx = for_driver(&d);
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let delete = format!("DELETE FROM {t} WHERE email = ? RETURNING email");
    let deleted = with_middleware_scope(|| {
        let mw = create_middleware::<(), _, fn()>(Some(common::observer(seen.clone())), None);
        use_middleware(&mw);
        raw_execute(&ctx, &delete, &[s("a")], false)
    })
    .expect("delete returning");
    assert_eq!(deleted.row_count, Some(1));
    assert_eq!(
        *seen.lock().unwrap(),
        [delete],
        "what the middleware received"
    );
    assert_eq!(
        rows(&d, &format!("SELECT email FROM {t}"), &[]).unwrap(),
        [row(&["email=b"])]
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// The execute hook sees the write of the `writeReturningSQL` leaf, not the read of its keys before it.
// @verifies GEN-13
#[test]
fn mysql_execute_hook_does_not_see_the_read_of_the_keys_of_a_write() {
    use litedbmodel_runtime::{create_middleware, use_middleware, with_middleware_scope};
    let d = driver();
    let t = tbl("keysmw");
    table(
        &d,
        &t,
        "(id INT PRIMARY KEY)",
        &[format!("INSERT INTO {t} (id) VALUES (1), (2)")],
    );
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let got = with_middleware_scope(|| {
        let mw = create_middleware::<(), _, fn()>(Some(common::observer(seen.clone())), None);
        use_middleware(&mw);
        let keys = keys_record(
            "",
            key_read(
                &format!("SELECT id FROM {t}"),
                vec![],
                " ORDER BY id FOR UPDATE",
            ),
            WireValue::Null,
            "",
            true,
            false,
        );
        leaf(&d, &format!("DELETE FROM {t}"), vec![], keys, None)
    })
    .expect("delete");
    assert_eq!(got, [row(&["id=1"]), row(&["id=2"])]);
    let first_words: Vec<String> = (seen.lock().unwrap().iter())
        .map(|sql| {
            sql.split_whitespace()
                .next()
                .unwrap_or_default()
                .to_string()
        })
        .collect();
    assert_eq!(first_words, ["BEGIN", "DELETE", "COMMIT"]);
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// The WHERE of this DELETE counts, in a variable of the session, the rows it is asked about: the read before the
/// DELETE names one row and the DELETE deletes all three. The call fails, and no row is gone.
// @verifies RAW-2-1, FR-009-06
#[test]
fn mysql_raw_delete_returning_of_another_number_of_rows_than_read_fails() {
    let d = driver();
    let t = tbl("rawcount");
    table(
        &d,
        &t,
        "(id INT PRIMARY KEY)",
        &[format!("INSERT INTO {t} (id) VALUES (1), (2), (3)")],
    );
    let ctx = for_driver(&d);
    let delete =
        format!("DELETE FROM {t} WHERE (@seen := COALESCE(@seen, 0) + 1) > 2 RETURNING id");
    let failure = common::scoped(|| raw_execute(&ctx, &delete, &[], false))
        .map(|r| r.row_count)
        .expect_err("another number of rows than were read");
    assert!(
        failure
            .message
            .contains("the write wrote 3 row(s), and 1 key(s) were read"),
        "{failure:?}"
    );
    assert_eq!(
        rows(&d, &format!("SELECT id FROM {t} ORDER BY id"), &[]).unwrap(),
        [row(&["id=1"]), row(&["id=2"]), row(&["id=3"])]
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// Outside a transaction, the application's own `DELETE … RETURNING` reads its rows, locks them and deletes
/// them in one transaction of its own: a row another session changes meanwhile is returned as it is deleted.
// @verifies RAW-2-1
#[test]
fn mysql_raw_delete_returning_outside_a_transaction_returns_the_rows_it_deleted() {
    let d = driver();
    let t = tbl("rawdeltx");
    table(
        &d,
        &t,
        "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant INT NOT NULL)",
        &[format!(
            "INSERT INTO {t} (email, tenant) VALUES ('a', 1), ('b', 1), ('c', 2)"
        )],
    );
    // The other session changes 'b' first and holds it: our read waits on it, and reads it as committed.
    let other = driver();
    let mut tx = other.begin_tx().expect("other BEGIN");
    tx.run(&format!("UPDATE {t} SET tenant = 2 WHERE email = 'b'"), &[])
        .expect("other update");
    let delete = format!("DELETE FROM {t} WHERE tenant = ? RETURNING email");
    let ours = std::thread::spawn(move || {
        let od = driver();
        let ctx = for_driver(&od);
        common::scoped(|| raw_execute(&ctx, &delete, &[Value::Int(1)], false)).map(|r| {
            r.rows
                .iter()
                .map(|row| row.get::<String>("email").unwrap())
                .collect::<Vec<_>>()
        })
    });
    until_running(&d, &format!("SELECT email FROM {t} "));
    tx.commit().expect("other COMMIT");
    let got = ours.join().expect("ours").expect("delete returning");
    assert_eq!(got, ["a"], "the rows it returned");
    assert_eq!(
        rows(&d, &format!("SELECT email FROM {t} ORDER BY id"), &[]).unwrap(),
        [row(&["email=b"]), row(&["email=c"])],
        "the rows it deleted are the rows it returned"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// The application's own `DELETE … WHERE … RETURNING` given to the `executeSQL` leaf of generated code returns the
/// rows it deleted. Inside a transaction it joins it: the rows a rolled-back transaction deleted stay.
// @verifies CRUD-4-1
#[test]
fn mysql_execute_sql_leaf_delete_returning_gives_the_rows_it_deleted() {
    let d = driver();
    let t = tbl("leafdel");
    table(
        &d,
        &t,
        "(id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64) NOT NULL)",
        &[format!("INSERT INTO {t} (name) VALUES ('a'), ('b')")],
    );
    let ctx = for_driver(&d);
    let delete = format!("DELETE FROM {t} WHERE id = ? RETURNING id, name /*scp:pk=id;ai=*/");
    let leaf = || execute_sql(&delete, vec![WireValue::Int(1)], "", "", 0, 0, None);
    let all = format!("SELECT id, name FROM {t} ORDER BY id");
    let rolled_back = with_ambient_transaction(&ctx, || {
        assert_eq!(
            leaf()?.iter().map(cells).collect::<Vec<_>>(),
            [row(&["id=1", "name=a"])],
            "the rows it returned in the transaction"
        );
        Err::<(), _>(BehaviorError::new(
            "ROLLED_BACK",
            "the transaction rolls back",
        ))
    });
    let e = rolled_back.unwrap_err();
    assert_eq!(e.code, "ROLLED_BACK", "{}", e.message);
    assert_eq!(
        rows(&d, &all, &[]).unwrap(),
        [row(&["id=1", "name=a"]), row(&["id=2", "name=b"])],
        "a rolled-back transaction keeps the rows it deleted"
    );
    let got = with_ambient_context(&ctx, leaf).unwrap_or_else(|e| panic!("{}", e.message));
    assert_eq!(
        got.iter().map(cells).collect::<Vec<_>>(),
        [row(&["id=1", "name=a"])],
        "the rows it returned"
    );
    assert_eq!(
        rows(&d, &all, &[]).unwrap(),
        [row(&["id=2", "name=b"])],
        "the rows it deleted are the rows it returned"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// Outside a transaction, the `executeSQL` leaf reads the rows of the application's own `DELETE … RETURNING`, locks
/// them and deletes them in one transaction of its own: a row another session changes meanwhile is returned as it
/// is deleted.
// @verifies CRUD-4-1
#[test]
fn mysql_execute_sql_leaf_delete_returning_outside_a_transaction_returns_the_rows_it_deleted() {
    let d = driver();
    let t = tbl("leafdeltx");
    table(
        &d,
        &t,
        "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant INT NOT NULL)",
        &[format!(
            "INSERT INTO {t} (email, tenant) VALUES ('a', 1), ('b', 1), ('c', 2)"
        )],
    );
    // The other session changes 'b' first and holds it: our read waits on it, and reads it as committed.
    let other = driver();
    let mut tx = other.begin_tx().expect("other BEGIN");
    tx.run(&format!("UPDATE {t} SET tenant = 2 WHERE email = 'b'"), &[])
        .expect("other update");
    let delete = format!("DELETE FROM {t} WHERE tenant = ? RETURNING email");
    let ours = std::thread::spawn(move || {
        let od = driver();
        let ctx = for_driver(&od);
        with_ambient_context(&ctx, || {
            execute_sql(&delete, vec![WireValue::Int(1)], "", "", 0, 0, None)
        })
        .map(|rows| rows.iter().map(cells).collect::<Vec<_>>())
        .map_err(|e| e.message)
    });
    until_running(&d, &format!("SELECT email FROM {t} "));
    tx.commit().expect("other COMMIT");
    let got = ours.join().expect("ours").expect("delete returning");
    assert_eq!(got, [row(&["email=a"])], "the rows it returned");
    assert_eq!(
        rows(&d, &format!("SELECT email FROM {t} ORDER BY id"), &[]).unwrap(),
        [row(&["email=b"]), row(&["email=c"])],
        "the rows it deleted are the rows it returned"
    );
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}

/// A condition a method hook adds to an updateMany or a delete on MySQL reaches the read of the keys before the
/// write too: the rows returned are those the write wrote, never a row the condition leaves out.
// @verifies CRUD-4-1
#[test]
fn mysql_returning_with_a_method_condition() {
    use litedbmodel_runtime::internal::write_returning_sql;
    use litedbmodel_runtime::{
        register_method_hook, with_middleware_scope, Dyn, MethodCall, MethodHook, MethodKind,
        MethodNext,
    };
    struct Tenant;
    impl MethodHook<usize> for Tenant {
        fn wrap(
            &self,
            _m: &Dyn,
            next: &MethodNext<usize>,
            args: &[Dyn],
        ) -> Result<usize, SqlFailure> {
            if let Some(call) = args[0].downcast_ref::<MethodCall>() {
                call.where_("tenant = ?", vec![Value::Int(7)]);
            }
            next(args)
        }
    }
    let d = driver();
    let t = tbl("mwcond");
    let ddl = "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL, tenant INT NOT NULL)";
    let seed = [format!(
        "INSERT INTO {t} (id, state, tenant) VALUES (1, 'open', 7), (2, 'open', 8), (3, 'open', 7)"
    )];
    let write = |sql: &str, call: &str, params: Vec<WireValue>| {
        let keys = keys_record(
            "",
            key_read(
                &format!("SELECT id FROM {t} WHERE state = ?"),
                vec![w("open")],
                " ORDER BY id FOR UPDATE",
            ),
            WireValue::Null,
            "",
            false,
            false,
        );
        let ctx = for_driver(&d);
        with_middleware_scope(|| {
            register_method_hook::<usize, _>(MethodKind::UpdateMany, Tenant);
            register_method_hook::<usize, _>(MethodKind::Delete, Tenant);
            with_ambient_context(&ctx, || {
                with_ambient_transaction(&ctx, || {
                    let n = params.len() as i64;
                    write_returning_sql(sql, params, keys, call, " AND ", sql.len() as i64, n, None)
                })
            })
        })
        .map(|got| got.iter().map(cells).collect::<Vec<_>>())
        .unwrap_or_else(|e| panic!("{}", e.message))
    };
    let all = format!("SELECT id, state FROM {t} ORDER BY id");

    table(&d, &t, ddl, &seed);
    let got = write(
        &format!("UPDATE {t} SET state = ? WHERE state = ?"),
        "T.updateMany:id,state,tenant",
        vec![w("claimed"), w("open")],
    );
    assert_eq!(got, [row(&["id=1"]), row(&["id=3"])], "updateMany");
    assert_eq!(
        rows(&d, &all, &[]).unwrap(),
        [
            row(&["id=1", "state=claimed"]),
            row(&["id=2", "state=open"]),
            row(&["id=3", "state=claimed"])
        ]
    );

    table(&d, &t, ddl, &seed);
    let got = write(
        &format!("DELETE FROM {t} WHERE state = ?"),
        "T.delete:id,state,tenant",
        vec![w("open")],
    );
    assert_eq!(got, [row(&["id=1"]), row(&["id=3"])], "delete");
    assert_eq!(rows(&d, &all, &[]).unwrap(), [row(&["id=2", "state=open"])]);
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("drop");
}
