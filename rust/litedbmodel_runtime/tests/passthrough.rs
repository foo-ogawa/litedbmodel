//! Passthrough columns (`CastColumns.passthrough`): a value of bytes is read as its base64 text, any other value as the
//! database's text of it — an integer as its digits, a time as the text a datetime column has — and NULL as NULL.
//! Live PostgreSQL behind `LITEDBMODEL_TX_ISOLATION`; SQLite is in `passthrough_sqlite.rs`.

mod common;

#[cfg(feature = "livedb")]
mod live {
    use super::common;
    use super::common::passthrough::{check, passthrough_read};
    use litedbmodel_runtime::internal::ExecDdl;
    use litedbmodel_runtime::PostgresDriver;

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
}
