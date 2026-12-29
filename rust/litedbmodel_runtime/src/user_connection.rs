//! The calls on a connection the application opened itself.

use std::cell::Cell;

use crate::cell::WireValue;
use crate::connection_routing::ConfigDialect;
use crate::driver::{forwarding_tx, forwarding_tx_no_begin, Driver, PreparedStatement, RunInfo};
use crate::errors::SqlFailure;
use crate::mysql_returning::{returned, tx_effect, MysqlConnection};
use crate::seam::{for_driver, ReadSpec, TxConnection};
use crate::value::{Row, Value};
use crate::value_codec::sent_params;

/// A connection the application opened, for [`with_connection`]: how a statement runs on it. A failure is a
/// [`SqlFailure::of_code`] of the code the database gave it, by which a transaction runs again after a deadlock and a
/// duplicate key is told from another failure.
// @implements CONF-13
pub trait UserConnection {
    /// The database it is a connection to.
    fn dialect(&self) -> ConfigDialect;

    /// The rows of a statement. Its params are written `$1`, `$2`, … on PostgreSQL and `?` on MySQL and SQLite; a list is a
    /// [`Value::Arr`] on PostgreSQL, and its JSON text on the others. An integer is a [`Value::Int`], a `float` or a
    /// `double` a [`Value::Float`], a boolean a [`Value::Bool`], bytes the base64 text of them, and any other value the text the
    /// database writes for it (a date, a time, a `decimal`, a JSON document).
    fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, SqlFailure>;

    /// Run a statement of no rows, `BEGIN` and `COMMIT` included: the rows it wrote, and on MySQL and SQLite the insert id.
    fn execute(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure>;

    /// Has the application a transaction open on it? A write is then part of that transaction, and
    /// [`DBModel::transaction`](crate::DBModel::transaction) fails: its `COMMIT` would end it.
    fn in_transaction(&self) -> bool;
}

/// Run `f` with its calls, and its transactions, on `connection`, which the application opened: it is not closed, and its
/// settings are not changed. The call is a connection scope of its own.
// @implements CONF-13
pub fn with_connection<R>(connection: &dyn UserConnection, f: impl FnOnce() -> R) -> R {
    let driver = OpenedDriver {
        connection,
        in_tx: Cell::new(false),
    };
    crate::leaves::with_ambient_context(&for_driver(&driver), f)
}

// @implements CONF-13
struct OpenedDriver<'c> {
    connection: &'c dyn UserConnection,
    /// A transaction of the runtime's is open on it.
    in_tx: Cell<bool>,
}

// @implements CONF-13
impl OpenedDriver<'_> {
    fn free(&self) -> Result<(), SqlFailure> {
        if self.connection.in_transaction() {
            return Err(SqlFailure::driver(
                "cannot start a transaction within a transaction: the application has one open on the connection it gave",
            ));
        }
        Ok(())
    }

    fn rows(&self, sql: &str, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        (self
            .connection
            .query(sql, &sent_params(params, self.dialect())))
        .map(Row::into_wire)
    }

    fn run(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let ran = self
            .connection
            .execute(sql, &sent_params(params, self.dialect()));
        match tx_effect(sql) {
            Some(false) => self.in_tx.set(false),
            Some(true) if ran.is_ok() => self.in_tx.set(true),
            _ => {}
        }
        ran
    }
}

// @implements CONF-13
impl Driver for OpenedDriver<'_> {
    fn dialect(&self) -> &'static str {
        match self.connection.dialect() {
            ConfigDialect::Postgres => "postgres",
            ConfigDialect::Mysql => "mysql",
            ConfigDialect::Sqlite => "sqlite",
        }
    }

    fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_> {
        Box::new(OpenedStatement {
            driver: self,
            sql: sql.to_string(),
        })
    }

    fn in_callers_transaction(&self) -> bool {
        self.connection.in_transaction()
    }

    fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        self.free()?;
        forwarding_tx(self)
    }

    fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure> {
        self.free()?;
        forwarding_tx_no_begin(self)
    }
}

// @implements CONF-13
struct OpenedStatement<'d> {
    driver: &'d OpenedDriver<'d>,
    sql: String,
}

// @implements CONF-13
impl PreparedStatement for OpenedStatement<'_> {
    fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure> {
        self.all_read(params, None)
    }

    fn all_read(
        &mut self,
        params: &[Value],
        read: Option<&ReadSpec>,
    ) -> Result<Vec<WireValue>, SqlFailure> {
        if self.driver.connection.dialect() == ConfigDialect::Mysql {
            let mut on = self.driver;
            if let Some(rows) = at_once(returned(&mut on, &self.sql, params, read)) {
                return rows;
            }
        }
        self.driver.rows(&self.sql, params)
    }

    fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.driver.run(&self.sql, params)
    }
}

// @implements CONF-13, CRUD-4-1
impl MysqlConnection for &OpenedDriver<'_> {
    fn in_transaction(&self) -> bool {
        self.in_tx.get() || self.connection.in_transaction()
    }

    async fn control(&mut self, sql: &str) -> Result<(), SqlFailure> {
        OpenedDriver::run(self, sql, &[]).map(|_| ())
    }

    async fn read(
        &mut self,
        sql: &str,
        params: &[Value],
        _binary: &[String],
    ) -> Result<Vec<WireValue>, SqlFailure> {
        self.rows(sql, params)
    }

    async fn write(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        OpenedDriver::run(self, sql, params)
    }
}

/// The result of a future that waits for nothing: the calls of a [`UserConnection`] return when they are done.
fn at_once<T>(future: impl std::future::Future<Output = T>) -> T {
    use std::task::{Context, Poll, Waker};
    match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => unreachable!("a call of a UserConnection does not wait"),
    }
}
