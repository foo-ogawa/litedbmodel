//! The Rust runtime of litedbmodel: what the generated modules call, and what a program needs around them.
//!
//! - a [`Driver`] ([`PostgresDriver`], [`MysqlDriver`], [`SqliteDriver`]) and an [`ExecutionContext`] on it
//!   ([`for_driver`], [`for_routing`]);
//! - [`with_ambient_context`] and [`transaction`], in which generated functions run, or [`blocking`] for code that is
//!   not async;
//! - middleware ([`SqlHook`], [`logger`]) and statements of your own ([`raw_query`], [`raw_execute`]).

pub mod blocking;
pub mod connection_routing;
pub mod dialect;
pub mod driver;
pub mod errors;
pub mod exec_context;
pub mod grouping;
pub mod leaves;
#[cfg(feature = "livedb")]
pub mod livedb;
pub mod middleware;
pub mod rt;
pub mod sql_render;
#[cfg(feature = "livedb")]
mod temporal;
pub mod tx_options;
mod value_codec;
pub mod wire;

/// Version mirrored from package.json by scripts/sync-versions.mjs (SSoT).
pub const VERSION: &str = "2.4.0";

pub use connection_routing::{
    build_routing_config, resolve_pool, session_reset_statements, session_statements, Clock,
    ConfigDialect, ConnectionConfig, ConnectionRegistry, ConnectionRegistryBuilder,
    ConnectionSetup, ManualClock, PoolFactory, PoolRole, ReaderWriterPools,
    ResolvedConnectionConfig, RoutingConfig, StickyMark, StickyOptions, SystemClock,
    WriterStickyClock, DEFAULT_CONNECTION,
};
#[cfg(feature = "livedb")]
pub use connection_routing::{mysql_pool_factory, pg_pool_factory};
pub use dialect::{dialect_for, to_dollar_placeholders, Dialect};
pub use driver::{BoxFuture, ConfiguredDriver, Connection, Driver, RunInfo, SqliteDriver};
pub use errors::{
    check_find_hard_limit, sql_failure_of, Cause, ConstraintKind, LimitExceededError,
    RowCountError, SqlFailure, LIMIT_CONTEXT_FIND, LIMIT_CONTEXT_RELATION,
};
pub use exec_context::{
    execute as seam_execute, for_driver, for_routing, run as seam_run, transaction,
    transaction_decided, with_ambient_context, ExecutionContext, SeamResult, StatementIntent,
    TxDecision, TxError,
};
pub use grouping::{attach_to_parent, dedupe_key_tuples, group_by_key, key_identity};
// What a module generated before 2.4.0 calls.
pub use leaves::{execute_sql, group_children, pluck_keys};
#[cfg(feature = "livedb")]
pub use livedb::{MysqlDriver, PostgresDriver};
pub use middleware::{
    clear_middlewares, create_middleware, logger, raw_execute, raw_query, register_method_hook,
    run_method, use_middleware, with_middleware_scope, with_middleware_scope_opts, Dyn, LogEntry,
    LoggerState, MethodCore, MethodHook, MethodKind, MethodNext, MiddlewareHandle, Next, RawResult,
    SqlHook,
};
pub use sql_render::{finalize_sql, render_placeholders};
pub use tx_options::{
    begin_statements, check_write_allowed, is_connection_error, is_retryable_tx_error,
    isolation_prelude, Dialect as TxDialect, IsolationLevel, TransactionOptions,
};
// A generated module reads these through `use litedbmodel_runtime::*`.
pub use wire::{
    probe_bool_at, probe_float_at, probe_int_at, probe_list_at, probe_row_at, probe_string_at,
    BehaviorError, ErrorDetail, ErrorKind, Probe, WireList, WireRow, WireValue,
};

/// A value whose type is known only at run time.
pub use behavior_contracts::Value;
