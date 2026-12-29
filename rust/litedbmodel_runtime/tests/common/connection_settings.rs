//! The scenarios of the settings of the connections (`connection_settings.rs`, `connection_settings_sqlite.rs`).

use std::sync::{Arc, Mutex, MutexGuard};

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    BehaviorError, DBConfig, DBConfigOptions, DBModel, LogReceiver, TransactionOptions,
};

const TABLE: &str = "connection_settings_rust";

/// The configuration of the process is one: the tests take turns.
static TURN: Mutex<()> = Mutex::new(());

pub fn turn() -> MutexGuard<'static, ()> {
    TURN.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn execute(statement: &str) -> Result<(), BehaviorError> {
    DBModel::execute(statement, &[]).map(|_| ())
}

pub fn transaction<R>(body: impl Fn() -> Result<R, BehaviorError>) -> Result<R, BehaviorError> {
    DBModel::transaction(body, TransactionOptions::default())
}

/// Keeps the statements and the failures a logger gets.
#[derive(Default)]
struct Log {
    statements: Mutex<Vec<String>>,
    failures: Mutex<Vec<String>>,
}

impl LogReceiver for Log {
    fn debug(&self, message: &str, _: &[&dyn std::fmt::Debug]) {
        if let Some(statement) = message.strip_prefix("SQL: ") {
            self.statements.lock().unwrap().push(statement.into());
        }
    }
    fn info(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn warn(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn error(&self, message: &str, _: &[&dyn std::fmt::Debug]) {
        self.failures.lock().unwrap().push(message.into());
    }
}

pub fn the_logger_gets_each_statement_and_each_failure(config: DBConfig) {
    let _turn = turn();
    let request = |logger: Option<Arc<Log>>, body: &dyn Fn() -> Result<(), BehaviorError>| {
        let options = DBConfigOptions {
            logger: logger.map(|log| log as Arc<dyn LogReceiver>),
            ..DBConfigOptions::default()
        };
        DBModel::set_config(config.clone(), options).expect("set_config");
        Middleware::run(body).expect("the request");
    };
    let insert = |v: i32| format!("INSERT INTO {TABLE} (v) VALUES ({v})");
    let missing = format!("SELECT v FROM {TABLE}_none");
    let log = Arc::new(Log::default());

    request(None, &|| {
        execute(&format!("DROP TABLE IF EXISTS {TABLE}"))?;
        execute(&format!("CREATE TABLE {TABLE} (v INT)"))
    });
    request(Some(log.clone()), &|| {
        transaction(|| execute(&insert(1)))?;
        let undone = transaction(|| {
            execute(&insert(2))?;
            Err::<(), _>(BehaviorError::new("UNDO", "undo"))
        });
        assert_eq!(undone.unwrap_err().code, "UNDO");
        assert!(log.failures.lock().unwrap().is_empty());
        assert!(transaction(|| execute(&missing)).is_err());
        assert!(execute(&missing).is_err());
        Ok(())
    });
    request(None, &|| execute(&format!("DROP TABLE {TABLE}")));

    let (first, second) = (insert(1), insert(2));
    let expected = [
        "BEGIN", &first, "COMMIT", "BEGIN", &second, "ROLLBACK", "BEGIN", &missing, "ROLLBACK",
        &missing,
    ];
    assert_eq!(*log.statements.lock().unwrap(), expected);
    let failures = log.failures.lock().unwrap();
    assert_eq!(failures.len(), 2, "{failures:?}");
    assert!(
        failures.iter().all(|f| f.contains(&missing)),
        "{failures:?}"
    );
}
