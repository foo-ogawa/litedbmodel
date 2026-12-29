//! Outside a transaction a statement is sent once, also when the connection is lost under it. No database is needed: the
//! driver is one whose every connection is lost.

use std::sync::{Arc, Mutex};

use litedbmodel_runtime::internal::TxConnection;
use litedbmodel_runtime::internal::WireValue;
use litedbmodel_runtime::{
    for_driver, raw_execute, with_ambient_context, Driver, PreparedStatement, RunInfo, SqlFailure,
    Value,
};

/// A pooled driver whose every connection is lost under the first statement sent on it. `sent` is every statement
/// a connection was given.
// @implements TX-8
struct LostDriver {
    sent: Arc<Mutex<Vec<String>>>,
}

// @implements TX-8
struct LostConnection {
    sent: Arc<Mutex<Vec<String>>>,
}

// @implements TX-8
impl LostConnection {
    // @implements TX-8
    fn lost(&self, sql: &str) -> SqlFailure {
        self.sent.lock().unwrap().push(sql.to_string());
        SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: "error communicating with database: Connection reset by peer".into(),
        }
    }
}

// @implements TX-8
impl TxConnection for LostConnection {
    // @implements TX-8
    fn execute(&mut self, sql: &str, _: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        Err(self.lost(sql))
    }
    // @implements TX-8
    fn run(&mut self, sql: &str, _: &[Value]) -> Result<RunInfo, SqlFailure> {
        Err(self.lost(sql))
    }
    // @implements TX-8
    fn release(self: Box<Self>, _: bool) -> Result<(), SqlFailure> {
        Ok(())
    }
    // @implements TX-8
    fn commit(self: Box<Self>) -> Result<(), SqlFailure> {
        unreachable!("no transaction is opened")
    }
    // @implements TX-8
    fn rollback(self: Box<Self>) -> Result<(), SqlFailure> {
        unreachable!("no transaction is opened")
    }
}

// @implements TX-8
impl Driver for LostDriver {
    // @implements TX-8
    fn prepare(&self, _: &str) -> Box<dyn PreparedStatement + '_> {
        unreachable!("a statement runs on the connection of its request")
    }
    // @implements TX-8
    fn pinned_connection(&self) -> Result<Option<Box<dyn TxConnection + Send + '_>>, SqlFailure> {
        Ok(Some(Box::new(LostConnection {
            sent: self.sent.clone(),
        })))
    }
    // @implements TX-8
    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        unreachable!("no transaction is opened")
    }
    // @implements TX-8
    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        unreachable!("no transaction is opened")
    }
}

/// Outside a transaction no statement is sent again after a connection error, a read included.
/// README.md@a93f47ca lines 1015-1017: "Writes are never re-sent"; docs/architecture.md@87c4c954 lines 322-332 name no
/// language but TypeScript that sends a read again.
// @verifies SQL-3-01, TX-8
#[test]
fn raw_execute_sends_a_statement_once_when_the_connection_is_lost() {
    for sql in ["SELECT name FROM t", "INSERT INTO t (name) VALUES ('a')"] {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let driver = LostDriver { sent: sent.clone() };
        let ctx = for_driver(&driver);
        let failure = with_ambient_context(&ctx, || raw_execute(&ctx, sql, &[], false))
            .map(|_| ())
            .expect_err("the connection is lost");
        assert!(
            failure.message.contains("Connection reset by peer"),
            "{sql}: {failure}"
        );
        assert_eq!(*sent.lock().unwrap(), [sql]);
    }
}
