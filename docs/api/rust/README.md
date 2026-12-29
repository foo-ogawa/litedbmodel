# litedbmodel API Reference (Rust)

<!--@embedoc:explanation id="DOC-96"-->
The public API of the Rust runtime (`litedbmodel_runtime`), generated from the sources by `npm run docs`.
<!--@embedoc:end-->

<!--@embedoc:api_index source="api_rust"-->
## Enumerations

### ConfigDialect

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The driver dialect a connection targets (mirrors the TS `ConnectionConfig.driver` union). Kept
distinct from [`crate::tx_options::Dialect`] so it carries the config-file default (`postgres`).

#### Implements

- `Debug`
- `Clone`
- `Copy`
- `StructuralPartialEq`
- `PartialEq`
- `Eq`

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="postgres"></a> `Postgres` |  |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="mysql"></a> `Mysql` |  |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="sqlite"></a> `Sqlite` |  |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

***

### PoolRole

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The role a pool is being built for (reader vs writer replica split). Mirrors the TS factory `role`.

#### Implements

- `Debug`
- `Clone`
- `Copy`
- `StructuralPartialEq`
- `PartialEq`
- `Eq`

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="reader"></a> `Reader` |  |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="writer"></a> `Writer` |  |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

***

### SeamResult

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The erased read/write result a Phase D SQL-level middleware wraps (design §4 D1). The registered
SQL hooks are HOMOGENEOUS over the read (`Vec<Value>`) and write ([`RunInfo`]) seams — the rust
analogue of the TS generic-`T`-erased-to-`unknown` hook — so ONE registration serves both. The
seam boxes its terminal into a `SeamResult`, folds the ambient hooks over it, then unboxes.

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="rows"></a> `Rows` | `(Vec<crate::value::Row>)` | The rows a read returned — [`execute`] terminal. | [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs) |
| <a id="run"></a> `Run` | `(crate::driver::RunInfo)` | A write result (affected summary) — [`run`] terminal. | [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs) |

***

### TxDecision

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The body's decision about how to end the transaction — so a body can legitimately ROLLBACK and
STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an error, it
returns `committed:false`). An `Err` from the body always rolls back + re-raises regardless.

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="commit"></a> `Commit` | `(R)` | COMMIT the owned connection, then return `R`. | [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs) |
| <a id="rollback"></a> `Rollback` | `(R)` | ROLLBACK the owned connection, then return `R` (a legitimate non-error outcome). | [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs) |

***

### MethodKind

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The kind of operation a method hook runs around. The generated code names it in every statement it
issues (`"User.find"`); a relation read names none.

#### Implements

- `Debug`
- `Clone`
- `Copy`
- `StructuralPartialEq`
- `PartialEq`
- `Eq`
- `Hash`

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="find"></a> `Find` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="findone"></a> `FindOne` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="findbyid"></a> `FindById` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="count"></a> `Count` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="create"></a> `Create` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="createmany"></a> `CreateMany` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="update"></a> `Update` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="updatemany"></a> `UpdateMany` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="delete"></a> `Delete` |  |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="query"></a> `Query` |  | The kind of every read statement — those of a generated method, a relation read, and [`raw_query`] — after the hooks of its operation added their conditions. Its result type is `Vec<Row>`. | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |

***

### IsolationLevel

Defined in: [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs)

The three portable SQL isolation levels the tx API exposes (matching the v2 public surface).
READ UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ
COMMITTED) nor a correctness-minded default wants it, and omitting it keeps the ports' enum
identical. The value maps to the canonical SQL phrase via [`IsolationLevel::phrase`].

#### Implements

- `Debug`
- `Clone`
- `Copy`
- `StructuralPartialEq`
- `PartialEq`
- `Eq`

#### Methods

##### phrase()

```rust
pub fn phrase(self) -> &'static str
```

Defined in: [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs)

The canonical SQL phrase for this level (e.g. `SERIALIZABLE`). Mirrors `isolationPhrase`.

###### Returns

`&'static str`

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="readcommitted"></a> `ReadCommitted` |  | `READ COMMITTED` — a statement sees rows committed before it began (no dirty reads). | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="repeatableread"></a> `RepeatableRead` |  | `REPEATABLE READ` — a re-read inside one tx sees the SAME snapshot (no non-repeatable reads). | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="serializable"></a> `Serializable` |  | `SERIALIZABLE` — the strongest level; concurrent txs serialize (PG raises 40001 on write-skew). | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |

***

### TxDialect

Defined in: [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs)

The dialect a tx runs against (the isolation-SQL is per-dialect). Mirrors the makeSQL `Dialect`.

#### Implements

- `Debug`
- `Clone`
- `Copy`
- `StructuralPartialEq`
- `PartialEq`
- `Eq`

#### Methods

##### parse()

```rust
pub fn parse(name: &str) -> Result<Dialect, SqlFailure>
```

Defined in: [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs)

Parse the dialect name the bundle carries (fail-closed on an unknown value).

###### Parameters

| Parameter | Type |
| ------ | ------ |
| `name` | `&str` |

###### Returns

`Result<Dialect,`[`SqlFailure`](classes/SqlFailure.md)`>`

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="postgres"></a> `Postgres` |  |  | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="mysql"></a> `Mysql` |  |  | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="sqlite"></a> `Sqlite` |  |  | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |

***

### Value

Defined in: [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs)

A value a statement binds, or a column's value.

#### Implements

- `Debug`
- `Clone`
- `StructuralPartialEq`
- `PartialEq`
- `From<WireValue>`
- `From<Value>`
- [`FromColumn`](interfaces/FromColumn.md)

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="null"></a> `Null` |  |  | [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs) |
| <a id="bool"></a> `Bool` | `(bool)` |  | [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs) |
| <a id="int"></a> `Int` | `(i64)` |  | [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs) |
| <a id="float"></a> `Float` | `(f64)` |  | [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs) |
| <a id="str"></a> `Str` | `(String)` |  | [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs) |
| <a id="arr"></a> `Arr` | `(Vec<Value>)` |  | [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs) |
| <a id="obj"></a> `Obj` | `(Vec<(String, Value)>)` | Key / value pairs, in the order they were inserted. | [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs) |

***

### Error

Defined in: [src/web.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/web.rs)

Why [`blocking`] did not return the closure's value.

#### Implements

- `Debug`
- `Display`
- `Error`

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="join"></a> `Join` | `(tokio::task::JoinError)` | The blocking task panicked or was cancelled. | [src/web.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/web.rs) |
| <a id="busy"></a> `Busy` |  | Another call of the same request still held the request's connections after the wait. | [src/web.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/web.rs) |

## Classes

- [ConnectionConfig](classes/ConnectionConfig.md)
- [PostgresOptions](classes/PostgresOptions.md)
- [PostgresSsl](classes/PostgresSsl.md)
- [MysqlOptions](classes/MysqlOptions.md)
- [MysqlSsl](classes/MysqlSsl.md)
- [ResolvedConnectionConfig](classes/ResolvedConnectionConfig.md)
- [RoutingConfig](classes/RoutingConfig.md)
- [BuiltPool](classes/BuiltPool.md)
- [ConnectionSetup](classes/ConnectionSetup.md)
- [RoutingHandle](classes/RoutingHandle.md)
- [DBConfig](classes/DBConfig.md)
- [DBConfigOptions](classes/DBConfigOptions.md)
- [DBModel](classes/DBModel.md)
- [DBBase](classes/DBBase.md)
- [RunInfo](classes/RunInfo.md)
- [PoolStatus](classes/PoolStatus.md)
- [SqliteDriver](classes/SqliteDriver.md)
- [SqlFailure](classes/SqlFailure.md)
- [LimitExceededError](classes/LimitExceededError.md)
- [ExecutionContext](classes/ExecutionContext.md)
- [AcquiredConnection](classes/AcquiredConnection.md)
- [PostgresDriver](classes/PostgresDriver.md)
- [MysqlDriver](classes/MysqlDriver.md)
- [SqlHookFn](classes/SqlHookFn.md)
- [Dyn](classes/Dyn.md)
- [MethodCall](classes/MethodCall.md)
- [MiddlewareDescriptor](classes/MiddlewareDescriptor.md)
- [middleware.Middleware](classes/middleware.Middleware.md)
- [MiddlewareHandle](classes/MiddlewareHandle.md)
- [LogEntry](classes/LogEntry.md)
- [LoggerState](classes/LoggerState.md)
- [RawResult](classes/RawResult.md)
- [TransactionOptions](classes/TransactionOptions.md)
- [Row](classes/Row.md)
- [LiteDBModelLayer](classes/LiteDBModelLayer.md)
- [LiteDBModelService](classes/LiteDBModelService.md)
- [ErrorDetail](classes/ErrorDetail.md)
- [BehaviorError](classes/BehaviorError.md)

## Interfaces

- [LogReceiver](interfaces/LogReceiver.md)
- [PreparedStatement](interfaces/PreparedStatement.md)
- [Driver](interfaces/Driver.md)
- [SqlError](interfaces/SqlError.md)
- [Middleware](interfaces/Middleware.md)
- [SqlHook](interfaces/SqlHook.md)
- [MethodHook](interfaces/MethodHook.md)
- [UserConnection](interfaces/UserConnection.md)
- [FromColumn](interfaces/FromColumn.md)

## Type Aliases

### PoolFactory

```rust
pub type PoolFactory<'f> = dyn Fn(&ResolvedConnectionConfig, PoolRole) -> Result<BuiltPool, crate::errors::SqlFailure> + 'f;
```

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

A driver's pool FACTORY (Phase C / #88 — the rust analogue of the TS `PoolFactory`): BUILD a pool
from a [`ResolvedConnectionConfig`] + a [`PoolRole`], returning the constructed [`Driver`]. This is
where the CONSTRUCTION knobs — pool sizing (`min_pool`/`max_pool`) + `keep_alive` — reach the real
driver (`PostgresDriver::connect_with_config` / `MysqlDriver::connect_with_config`), because those
are pool-CONSTRUCTION options a pre-built pool can no longer accept. [`build_routing_config`] OWNS
the call to this factory with the RESOLVED config, so the configured sizing is the SOLE source of
the pool's cap — there is no second raw pool-construction path. `role` lets a factory build a
distinct replica pool for the reader vs. the writer (e.g. a different host) while sharing the sizing
config; a factory that returns the SAME driver for both roles collapses to single-pool.

The module stays driver-AGNOSTIC: the factory is supplied by the caller (this module constructs no
live driver — `pg_pool_factory` / `mysql_pool_factory` live behind the `livedb` feature). `Fn` (not
`FnMut`) + `Send + Sync` so a builder can call it once per role.

***

### SeamNext

```rust
pub type SeamNext<'n, T> = dyn Fn(&str, &[crate::value::Value]) -> Result<T, crate::errors::SqlFailure> + 'n;
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The terminal of a middleware chain: resolve the connection + execute (the seam's ②③).

***

### SqlNext

```rust
pub type SqlNext<'n> = dyn Fn(&str, &[crate::value::Value]) -> Result<crate::seam::SeamResult, crate::errors::SqlFailure> + 'n;
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The seam terminal a SQL-level hook delegates to: `(sql, params) -> SeamResult`. Runs the rest of
the chain then the connection-resolve + execute terminal (the seam's ②③). Mirrors the TS
`SqlNext`. `SeamResult` is the erased read/write result ([`SeamResult::Rows`] / [`SeamResult::Run`])
so ONE hook shape serves both the read (`Vec<Value>`) and write ([`RunInfo`]) seams — the rust
analogue of the TS generic-`T`-erased-to-`unknown` hook.

***

### MethodNext

```rust
pub type MethodNext<'n, R> = dyn Fn(&[Dyn]) -> Result<R, crate::errors::SqlFailure> + 'n;
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The `next` of a method hook: run the rest of the method chain + the operation, returning its result.
`R` is the operation's result type: a generated method's is `usize` — the count of a count, else the
number of rows the statement returned or wrote — and what a hook passes to `next` is not read there.

***

### StateAny

```rust
pub type StateAny = dyn std::any::Any + Send + Sync;
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Opaque per-scope middleware state (the rust analogue of the TS state object; a `Logger` stores its
`entries` here), stored type-erased as `Arc<dyn Any + Send + Sync>` and downcast to the concrete
state type. Interior mutability is the middleware's own concern (a `Logger` uses a `Mutex`),
because a scope's state is read through a shared reference.

## Variables

### LIMIT\_CONTEXT\_FIND

```rust
pub const LIMIT_CONTEXT_FIND: &str = "find";
```

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

[`LimitExceededError::context`] of a read over its `findHardLimit`.

***

### LIMIT\_CONTEXT\_RELATION

```rust
pub const LIMIT_CONTEXT_RELATION: &str = "relation";
```

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

[`LimitExceededError::context`] of a relation read over its `hasManyHardLimit`.

***

### VERSION

```rust
pub const VERSION: &str = "2.4.0";
```

Defined in: [src/lib.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/lib.rs)

Version mirrored from package.json by scripts/sync-versions.mjs (SSoT).

## Functions

- [build\_routing\_config](functions/build_routing_config.md)
- [pg\_pool\_factory](functions/pg_pool_factory.md)
- [mysql\_pool\_factory](functions/mysql_pool_factory.md)
- [close\_all\_pools](functions/close_all_pools.md)
- [for\_driver](functions/for_driver.md)
- [for\_routing](functions/for_routing.md)
- [with\_transaction\_decided](functions/with_transaction_decided.md)
- [transaction\_decided](functions/transaction_decided.md)
- [transaction\_decided\_on](functions/transaction_decided_on.md)
- [with\_ambient\_context](functions/with_ambient_context.md)
- [with\_ambient\_transaction](functions/with_ambient_transaction.md)
- [register\_method\_hook](functions/register_method_hook.md)
- [run\_method](functions/run_method.md)
- [with\_middleware\_scope](functions/with_middleware_scope.md)
- [with\_middleware\_scope\_opts](functions/with_middleware_scope_opts.md)
- [use\_middleware](functions/use_middleware.md)
- [remove\_middleware](functions/remove_middleware.md)
- [remove\_method\_hook](functions/remove_method_hook.md)
- [register\_middleware](functions/register_middleware.md)
- [create\_middleware](functions/create_middleware.md)
- [clear\_middlewares](functions/clear_middlewares.md)
- [active\_sql\_hooks](functions/active_sql_hooks.md)
- [wrap\_ambient](functions/wrap_ambient.md)
- [logger](functions/logger.md)
- [raw\_execute](functions/raw_execute.md)
- [raw\_query](functions/raw_query.md)
- [is\_connection\_error](functions/is_connection_error.md)
- [with\_connection](functions/with_connection.md)
- [blocking](functions/blocking.md)

<!--@embedoc:end-->
