//! Passthrough columns (`CastColumns.passthrough`): a value of bytes is read as its base64 text, any other value as the
//! database's text of it — an integer as its digits, a time as the text a datetime column has — and NULL as NULL.
//! Live PostgreSQL and MySQL behind `LITEDBMODEL_TX_ISOLATION`; SQLite is in `passthrough_sqlite.rs`.

mod common;

#[cfg(feature = "livedb")]
mod live {
    use super::common;
    use super::common::passthrough::{check, passthrough_read};
    use litedbmodel_runtime::internal::ExecDdl;
    use litedbmodel_runtime::internal::{WireList, WireRow, WireValue};
    use litedbmodel_runtime::{for_driver, with_ambient_context};
    use litedbmodel_runtime::{MysqlDriver, PostgresDriver};

    // @implements GEN-12
    const GATE: &str = "LITEDBMODEL_TX_ISOLATION";

    // @implements GEN-12
    fn table(driver: &dyn ExecDdl, tbl: &str, ddl: &str, insert: &str) {
        driver
            .exec_ddl(&[
                format!("DROP TABLE IF EXISTS {tbl}"),
                format!("CREATE TABLE {tbl} {ddl}"),
                insert.to_string(),
            ])
            .expect("table");
    }

    // @verifies GEN-12
    #[test]
    fn passthrough_columns_pg() {
        common::require_live_db(GATE);
        let driver = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
        let tbl = format!("scp_rs_pt_{}", std::process::id());
        table(
            &driver,
            &tbl,
            "(data BYTEA, label TEXT, n BIGINT, at TIMESTAMP, none BYTEA)",
            &format!("INSERT INTO {tbl} VALUES (decode('0001ff', 'hex'), 'abc', 5, '2024-06-15 10:30:00', NULL)"),
        );
        check("postgres", &passthrough_read(&driver, &tbl));
        driver
            .exec_ddl(&[format!("DROP TABLE IF EXISTS {tbl}")])
            .expect("drop");
    }

    // @verifies GEN-12
    #[test]
    fn passthrough_columns_mysql() {
        common::require_live_db(GATE);
        let driver = MysqlDriver::connect(&common::mysql_url()).expect("mysql connect");
        let tbl = format!("scp_rs_pt_{}", std::process::id());
        table(
            &driver,
            &tbl,
            "(data BLOB, label VARCHAR(16), n BIGINT, at DATETIME, none VARBINARY(8))",
            &format!(
                "INSERT INTO {tbl} VALUES (UNHEX('0001FF'), 'abc', 5, '2024-06-15 10:30:00', NULL)"
            ),
        );
        check("mysql", &passthrough_read(&driver, &tbl));
        driver
            .exec_ddl(&[format!("DROP TABLE IF EXISTS {tbl}")])
            .expect("drop");
    }

    /// A write on MySQL that returns the primary keys of its rows, with a passthrough column in what it returns: the
    /// spec of the statement holds both, and the BLOB of the rows it returns is read as base64.
    // @verifies GEN-12, CRUD-4-1
    #[test]
    fn passthrough_in_the_rows_a_write_returns_mysql() {
        use litedbmodel_runtime::internal::write_returning_sql;
        use litedbmodel_runtime::with_ambient_transaction;
        common::require_live_db(GATE);
        let driver = MysqlDriver::connect(&common::mysql_url()).expect("mysql connect");
        let tbl = format!("scp_rs_ptret_{}", std::process::id());
        table(
            &driver,
            &tbl,
            "(id INT PRIMARY KEY, data BLOB, state VARCHAR(8))",
            &format!(
                "INSERT INTO {tbl} VALUES (1, UNHEX('0001FF'), 'open'), (2, UNHEX('6869'), 'done')"
            ),
        );
        let text = |s: &str| WireValue::Str(s.to_string().into());
        let row = |pairs: Vec<(&'static str, WireValue)>| WireRow {
            entries: pairs.into_iter().map(|(k, v)| (k.into(), v)).collect(),
        };
        let list = |items: Vec<WireValue>| WireValue::List(WireList { items });
        let before = WireValue::Row(row(vec![
            (
                "sql",
                text(&format!("SELECT id, data FROM {tbl} WHERE state = ?")),
            ),
            ("params", list(vec![text("open")])),
            ("tail", text(" ORDER BY id FOR UPDATE")),
        ]));
        let keys = row(vec![
            ("idColumn", text("")),
            ("before", before),
            ("after", WireValue::Null),
            ("anchorSql", text("")),
            ("counted", WireValue::Bool(false)),
            ("skipsDuplicate", WireValue::Bool(false)),
            ("duplicates", WireValue::Null),
        ]);
        let cast = WireValue::Row(row(vec![
            ("bool", WireValue::Null),
            ("text", WireValue::Null),
            ("passthrough", list(vec![text("data")])),
        ]));
        let opts = row(vec![
            ("db", WireValue::Null),
            ("parts", WireValue::Null),
            ("guard", WireValue::Null),
            ("cast", cast),
        ]);
        let sql = format!("UPDATE {tbl} SET state = ? WHERE state = ?");
        let ctx = for_driver(&driver);
        let rows = with_ambient_context(&ctx, || {
            with_ambient_transaction(&ctx, || {
                write_returning_sql(
                    &sql,
                    vec![text("claimed"), text("open")],
                    Some(keys),
                    "",
                    "",
                    0,
                    0,
                    Some(opts),
                )
            })
        })
        .unwrap_or_else(|e| panic!("{}", e.message));
        let [WireValue::Row(r)] = rows.as_slice() else {
            panic!("one row, got {}", rows.len())
        };
        let data = r
            .entries
            .iter()
            .find(|(k, _)| k == "data")
            .map(|(_, v)| v.clone());
        assert_eq!(data, Some(text("AAH/")));
        driver
            .exec_ddl(&[format!("DROP TABLE IF EXISTS {tbl}")])
            .expect("drop");
    }
}
