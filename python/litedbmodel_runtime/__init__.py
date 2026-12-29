"""litedbmodel v2 SCP — Python runtime.

The Python leg of the multi-language SCP runtime: the SQL-backend concerns a bc ``python-native`` module
needs at run time — the op-agnostic leaf transports it calls
(:mod:`~litedbmodel_runtime.leaves`), the execution context they run on (connection routing, middleware, transactions),
the drivers, the relation grouping and the render-layer placeholder resolution. The generated module
carries the execution plan, the expressions and the de-box itself; it imports this package for the
transports only, and nothing here evaluates an IR.
"""

from __future__ import annotations

from .exec_context import (
    AcquiredConnection,
    ExecutionContext,
    TxDecision,
    commit,
    context_for_driver,
    rollback,
    transaction,
    with_transaction_decided,
)
from .tx_options import (
    IsolationLevel,
    SqlOutsideScopeError,
    TransactionOptions,
    WriteInReadOnlyContextError,
    WriteOutsideTransactionError,
    is_connection_error,
)
from .middleware import (
    LogEntry,
    Logger,
    Middleware,
    MiddlewareDescriptor,
    MiddlewareHandle,
    RawResult,
    clear_middlewares,
    create_middleware,
    raw_execute,
    raw_query,
    use,
    with_middleware_scope,
)
from .connection_routing import (
    ConnectionConfig,
    ConnectionSetup,
    RoutingConfig,
    build_routing_config,
    close_all_pools,
    mysql_pool_factory,
    pg_pool_factory,
    with_writer,
)
from .asgi import LiteDBModelMiddleware
from .dbmodel import DBModel
from .driver import LogReceiver
from .driver import Driver, MysqlDriver, MysqlOptions, MysqlSsl, PostgresDriver, PostgresOptions, PostgresSsl, RunInfo, SqliteDriver
from .errors import LimitExceededError, SqlFailure, TransactionClosedError, TransactionRolledBackError
from .leaves import with_leaf_transport

# @implements PUB-1
__version__ = "2.4.0"

# What an application uses. Every other name of the submodules is internal: it has no compatibility promise
# Generated code imports `litedbmodel_runtime.leaves`.
# @implements API-1
__all__ = [
    "__version__",
    # the connections an application configures, and the request and transaction it runs in
    "DBModel",
    "LogReceiver",
    "LiteDBModelMiddleware",
    "Middleware",
    "transaction",
    # a transaction whose function says how it ends: `commit(value)` or `rollback(value)`
    "with_transaction_decided",
    "TxDecision",
    "commit",
    "rollback",
    "with_writer",
    "TransactionOptions",
    "AcquiredConnection",
    "IsolationLevel",
    # middleware
    "create_middleware",
    "use",
    "clear_middlewares",
    "with_middleware_scope",
    "Logger",
    "LogEntry",
    "MiddlewareHandle",
    "MiddlewareDescriptor",
    "RunInfo",
    # SQL of its own
    "raw_execute",
    "raw_query",
    "RawResult",
    # errors
    "SqlFailure",
    "LimitExceededError",
    "SqlOutsideScopeError",
    "TransactionClosedError",
    "TransactionRolledBackError",
    "is_connection_error",
    "WriteOutsideTransactionError",
    "WriteInReadOnlyContextError",
    # an ExecutionContext of its own, in place of DBModel.set_config
    "with_leaf_transport",
    "ExecutionContext",
    "context_for_driver",
    "Driver",
    "SqliteDriver",
    "PostgresDriver",
    "MysqlDriver",
    "MysqlOptions",
    "MysqlSsl",
    "PostgresOptions",
    "PostgresSsl",
    "build_routing_config",
    "ConnectionConfig",
    "ConnectionSetup",
    "RoutingConfig",
    "pg_pool_factory",
    "mysql_pool_factory",
    "close_all_pools",
]
