//! Native shared runtime for the typed-native codegen path: Driver/exec seam and the op-agnostic leaves.
//! rust is native-codegen ONLY — there is no IR-exec interpreter.
//!
//! What the crate root names is what an application uses. `generated` belongs to generated code and `internal` to this
//! repository's own tests: neither has a compatibility promise.

mod cast;
mod cell;
mod connection_routing;
mod db_model;
mod driver;
mod errors;
mod leaves;
/// WS7g (#36) live PostgreSQL / MySQL drivers — behind the `livedb` feature so the default
/// conformance build (SQLite bar) needs neither the `postgres` nor `mysql` crate.
#[cfg(feature = "livedb")]
mod livedb;
mod method_values;
pub mod middleware;
mod mysql_returning;
#[cfg(feature = "livedb")]
mod postgres_tls;
mod query;
mod relations;
#[path = "exec_context.rs"]
mod seam;
mod sql_render;
mod tx_options;
mod user_connection;
mod value;
mod value_codec;
#[cfg(feature = "web")]
pub mod web;
mod wire;

/// Version mirrored from package.json by scripts/sync-versions.mjs (SSoT).
// @implements PUB-1
pub const VERSION: &str = "2.4.1";

// ── the connections an application configures, and the request and transaction it runs in ──
pub use db_model::{close_all_pools, DBBase, DBConfig, DBConfigOptions, DBModel, LogReceiver};
/// The seam's hook: an application implements [`Middleware`] with the terminal it delegates to, [`SeamNext`].
pub mod exec_context {
    pub use crate::seam::{Middleware, SeamNext};
}
pub use exec_context::Middleware;
pub use seam::{
    transaction_decided, transaction_decided_on, with_transaction_decided, AcquiredConnection,
    TxDecision,
};
pub use tx_options::{
    is_connection_error, Dialect as TxDialect, IsolationLevel, TransactionOptions,
};

// ── middleware ──
pub use middleware::{
    clear_middlewares, create_middleware, logger, register_method_hook, remove_method_hook,
    remove_middleware, run_method, use_middleware, with_middleware_scope,
    with_middleware_scope_opts, Dyn, LogEntry, LoggerState, MethodCall, MethodHook, MethodKind,
    MethodNext, MiddlewareHandle, SqlHook, SqlHookFn, SqlNext,
};

// ── SQL of its own, and what it returns ──
pub use driver::{PoolStatus, RunInfo};
pub use middleware::{raw_execute, raw_query, RawResult};
pub use seam::SeamResult;
pub use value::{FromColumn, Row, Value};

// ── errors ──
pub use errors::{
    LimitExceededError, SqlError, SqlFailure, LIMIT_CONTEXT_FIND, LIMIT_CONTEXT_RELATION,
};
pub use wire::{BehaviorError, ErrorDetail};

// ── an ExecutionContext of its own, in place of `DBModel::set_config` ──
pub use connection_routing::{
    build_routing_config, BuiltPool, ConfigDialect, ConnectionConfig, ConnectionSetup,
    MysqlOptions, MysqlSsl, PoolFactory, PoolRole, PostgresOptions, PostgresSsl,
    ResolvedConnectionConfig, RoutingConfig, RoutingHandle,
};
#[cfg(feature = "livedb")]
pub use connection_routing::{mysql_pool_factory, pg_pool_factory};
pub use driver::{Driver, PreparedStatement, SqliteDriver};
pub use leaves::{with_ambient_context, with_ambient_transaction};
#[cfg(feature = "livedb")]
pub use livedb::{MysqlDriver, PostgresDriver};
pub use seam::{for_driver, for_routing, ExecutionContext};
pub use user_connection::{with_connection, UserConnection};

/// What generated code uses, and it alone: the leaves (the `@leaf static` declarations of
/// `src/scp/leaf-transport.ts`) and the values on their way to and from them.
#[doc(hidden)]
pub mod generated {
    pub use crate::leaves::{
        date_text, fraction_key, fraction_key_of, hex_text, like_text, now, number_text, numeral,
        page_count, run_with_writer,
    };
    pub use crate::query::{
        _CapGuard, _CastColumns, _ExecOptions, _KeyRead, _Pair, _PartItem, _StatementPart,
        _TransactionOptions, _WrittenKeys, batches, concat, distinct, first, firsts, json_text,
        one, query, run_in_transaction, run_sql, seconds, take_lock, tuples, writable,
        write_returning, write_sql, Field, Key, Param, Reader, State,
    };
    pub use crate::relations::{
        held_in, joined, keys_to_match, loaded_many, loaded_one, pair_of, related, related_by_text,
        row_group, with_equal_keys, RowGroup, RowGroup as _RowGroup, RowKey, RowKeys,
        WithRelations,
    };
    pub use crate::wire::*;
}

/// What the integration tests of this repository reach besides the above.
#[doc(hidden)]
pub mod internal {
    pub use crate::cell::{WireList, WireRow, WireValue};
    pub use crate::connection_routing::{ConnectionRegistry, ReaderWriterPools};
    pub use crate::leaves::{execute_sql, write_returning_sql, write_sql};
    #[cfg(feature = "livedb")]
    pub use crate::livedb::ExecDdl;
    pub use crate::middleware::{register_middleware, MiddlewareDescriptor};
    pub use crate::seam::{
        execute as seam_execute, run as seam_run, transaction, transaction_on, with_transaction,
        KeyRead, ReadSpec, StatementIntent, TxConnection, WrittenKeys,
    };
    pub use crate::tx_options::Dialect as TxDialect;
}
