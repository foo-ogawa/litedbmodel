//! A middleware is taken off alone or with all of them, and a scope can start without the middlewares of the process. These
//! registrations are the process's, so they have a test binary of their own.

use std::sync::{Arc, Mutex};

use litedbmodel_runtime::{
    clear_middlewares, create_middleware, for_driver, is_connection_error, raw_query,
    register_method_hook, remove_method_hook, remove_middleware, run_method, use_middleware,
    with_ambient_context, with_middleware_scope, with_middleware_scope_opts, BehaviorError,
    ConfigDialect, DBConfig, DBConfigOptions, DBModel, Dyn, LogReceiver, MethodHook, MethodKind,
    MethodNext, MiddlewareHandle, SqlFailure, SqlHookFn, SqlNext, SqliteDriver, Value,
};

type Ran = Arc<Mutex<Vec<String>>>;

fn named(ran: &Ran, name: &'static str) -> MiddlewareHandle<()> {
    let ran = ran.clone();
    let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
        ran.lock().unwrap().push(name.to_string());
        next(sql, params)
    });
    create_middleware::<(), _, fn()>(Some(hook), None)
}

struct Counted(Ran);
impl MethodHook<usize> for Counted {
    fn wrap(
        &self,
        _model: &Dyn,
        next: &MethodNext<usize>,
        args: &[Dyn],
    ) -> Result<usize, SqlFailure> {
        self.0.lock().unwrap().push("find".to_string());
        next(args)
    }
}

struct Log(Ran);
impl LogReceiver for Log {
    fn debug(&self, message: &str, _: &[&dyn std::fmt::Debug]) {
        self.0.lock().unwrap().push(message.to_string());
    }
    fn info(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn warn(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn error(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
}

// @verifies GEN-13, MW-2, CONF-3, FR-034-06
#[test]
fn a_middleware_is_taken_off_alone_or_with_all_sqlite() {
    let db = SqliteDriver::in_memory(&[]).unwrap();
    let ran: Ran = Arc::default();
    let read = || {
        ran.lock().unwrap().clear();
        let ctx = for_driver(&db);
        with_ambient_context(&ctx, || raw_query(&ctx, "SELECT 1", &[])).unwrap();
        run_method::<usize>(MethodKind::Find, Dyn::unit(), |_| Ok(0), &[]).unwrap();
        ran.lock().unwrap().join(",")
    };
    let (a, b, own) = (named(&ran, "a"), named(&ran, "b"), named(&ran, "own"));
    use_middleware(&a);
    use_middleware(&b);
    let find = register_method_hook::<usize, _>(MethodKind::Find, Counted(ran.clone()));
    assert_eq!(read(), "a,b,find");

    let inside = with_middleware_scope_opts(false, || {
        let none = read();
        use_middleware(&own);
        (none, read(), with_middleware_scope(read))
    });
    assert_eq!(inside, (String::new(), "own".into(), "own".into()));

    assert!(remove_middleware(&a));
    assert!(!remove_middleware(&a), "it is off already");
    assert_eq!(read(), "b,find");
    assert!(remove_method_hook(find));
    assert_eq!(read(), "b");

    // The logger of the configuration is not the application's to take off.
    let lines: Ran = Arc::default();
    let config = || DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: ":memory:".into(),
        ..DBConfig::default()
    };
    let logger = Some(Arc::new(Log(lines.clone())) as Arc<dyn LogReceiver>);
    let options = DBConfigOptions {
        logger,
        ..DBConfigOptions::default()
    };
    DBModel::set_config(config(), options).unwrap();
    clear_middlewares();
    assert_eq!(read(), "");
    lines.lock().unwrap().clear();
    with_middleware_scope_opts(false, read);
    assert!(
        lines.lock().unwrap().contains(&"SQL: SELECT 1".to_string()),
        "{lines:?}"
    );
    DBModel::set_config(config(), DBConfigOptions::default()).unwrap();
}

/// The failure of a generated function is read by its causes, and the function can be passed as a value.
// @verifies TX-14
#[test]
fn a_connection_failure_is_told_from_another() {
    let sql = |message: &str| SqlFailure {
        wrapped: None,
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: message.into(),
    };
    let lost = sql("Connection lost: the server closed the connection");
    let mut generated = BehaviorError::new("OP_FAILED", "x");
    generated.cause = Some(Arc::new(lost.clone()));
    assert!(is_connection_error(&lost) && is_connection_error(&generated));
    assert!(
        is_connection_error(&Box::new(lost.clone()))
            && is_connection_error(&Arc::new(lost.clone()))
    );
    assert!(Some(&lost).is_some_and(is_connection_error));
    assert!(!is_connection_error(&sql("UNIQUE constraint failed: t.id")));
    assert!(!is_connection_error(&BehaviorError::new(
        "LIMIT_EXCEEDED",
        "x"
    )));
}
