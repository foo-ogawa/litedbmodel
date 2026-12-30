# litedbmodel API Reference (Go)

<!--@embedoc:explanation id="DOC-95"-->
The public API of the Go runtime (`github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime` and its `wire` package), generated from the sources by `npm run docs`.
<!--@embedoc:end-->

<!--@embedoc:api_index source="api_go"-->
## Classes

- [AcquiredConnection](classes/AcquiredConnection.md)
- [ConnectionConfig](classes/ConnectionConfig.md)
- [ResolvedConnectionConfig](classes/ResolvedConnectionConfig.md)
- [SQLDBPool](classes/SQLDBPool.md)
- [RoutingConfig](classes/RoutingConfig.md)
- [BuiltPool](classes/BuiltPool.md)
- [ConnectionSetup](classes/ConnectionSetup.md)
- [BuiltRouting](classes/BuiltRouting.md)
- [DBConfig](classes/DBConfig.md)
- [DBConfigOptions](classes/DBConfigOptions.md)
- [DBBase](classes/DBBase.md)
- [SqlFailure](classes/SqlFailure.md)
- [LimitExceededError](classes/LimitExceededError.md)
- [RunInfo](classes/RunInfo.md)
- [ExecutionContext](classes/ExecutionContext.md)
- [TxDecision](classes/TxDecision.md)
- [MethodCall](classes/MethodCall.md)
- [MiddlewareDescriptor](classes/MiddlewareDescriptor.md)
- [MiddlewareConfig](classes/MiddlewareConfig.md)
- [MiddlewareHandle](classes/MiddlewareHandle.md)
- [LogEntry](classes/LogEntry.md)
- [LoggerState](classes/LoggerState.md)
- [LoggerOptions](classes/LoggerOptions.md)
- [RawResult](classes/RawResult.md)
- [RawExecuteOptions](classes/RawExecuteOptions.md)
- [MysqlOptions](classes/MysqlOptions.md)
- [MysqlSSL](classes/MysqlSSL.md)
- [PostgresOptions](classes/PostgresOptions.md)
- [F\_\_ExecOptions](classes/F__ExecOptions.md)
- [F\_\_StatementPart](classes/F__StatementPart.md)
- [F\_\_PartItem](classes/F__PartItem.md)
- [F\_\_CapGuard](classes/F__CapGuard.md)
- [F\_\_CastColumns](classes/F__CastColumns.md)
- [F\_\_WrittenKeys](classes/F__WrittenKeys.md)
- [F\_\_KeyRead](classes/F__KeyRead.md)
- [F\_\_TransactionOptions](classes/F__TransactionOptions.md)
- [Field](classes/Field.md)
- [Reader](classes/Reader.md)
- [F\_\_Pair](classes/F__Pair.md)
- [RowGroup](classes/RowGroup.md)
- [Rows](classes/Rows.md)
- [SqliteOptions](classes/SqliteOptions.md)
- [TransactionOptions](classes/TransactionOptions.md)
- [SqlOutsideScopeError](classes/SqlOutsideScopeError.md)
- [ErrorDetail](classes/ErrorDetail.md)
- [BehaviorError](classes/BehaviorError.md)

## Interfaces

- [LogReceiver](interfaces/LogReceiver.md)
- [SQLDB](interfaces/SQLDB.md)

## Type Aliases

### PoolCloser

```go
type PoolCloser func() error
```

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

PoolCloser closes a pool's underlying connections (a *sql.DB Close). Mirrors the TS PoolCloser.

***

### PoolFactory

```go
type PoolFactory func(config ResolvedConnectionConfig, role string) (BuiltPool, error)
```

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

PoolFactory BUILDS a pool from a [ResolvedConnectionConfig] + a role, returning the [connPool] seam
adapter plus a [PoolCloser]. This is where the CONSTRUCTION knobs — pool sizing (MaxPool) +
IdleTimeoutMillis + KeepAlive/KeepAliveInitialDelayMillis + ConnectTimeoutMillis — reach the real
*sql.DB (opened, then SetMaxOpenConns/SetMaxIdleConns/SetConnMaxIdleTime) and its
driver, because in go those are set on the *sql.DB AFTER it is opened — NOT on a pre-built shared
*sql.DB (the #87 blocker).

[BuildRoutingConfig] OWNS the call to this factory with the RESOLVED config, so the configured
sizing/keepAlive is the SOLE source of the pool's cap. role lets a factory build a distinct replica
pool for the reader vs. the writer while sharing the sizing config; a factory that returns the SAME
pool for both roles collapses to single-pool (Reader == Writer). Mirrors the TS PoolFactory shape
(config, role) → { pool, close }.

***

### SqlFailureKind

```go
type SqlFailureKind string
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

SqlFailureKind is the SCP failure kind a SQL driver error maps to (errors.ts SqlFailureKind).

***

### LimitExceededContext

```go
type LimitExceededContext string
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

LimitExceededContext is the context a LimitExceededError was raised from (errors.ts
LimitExceededContext; v1 LimitExceededError):
  - "find"     — a top-level read exceeded findHardLimit. The read injects `LIMIT hardLimit + 1`
    when the author set no explicit limit, so the reported Count is the N+1 fetch size: the TOTAL
    is only known to be MORE than the limit.
  - "relation" — a hasMany relation batch exceeded hasManyHardLimit. The read stops at the limit + 1 too,
    so the TOTAL can be more than the reported Count.


***

### SeamNext

```go
type SeamNext func(sql string, args []any) (T, error)
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

SeamNext is the terminal of a middleware chain: resolve the connection + execute (the seam's ②③).

#### Type Parameters

| Type Parameter |
| ------ |
| `T` |

***

### ReadMiddleware

```go
type ReadMiddleware func(sql string, args []any, next SeamNext[Rows]) (Rows, error)
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

ReadMiddleware / WriteMiddleware wrap a statement, delegating to `next` (Phase D supplies the
registration API). Kept homogeneous per result type (rows / a run summary) so the fold is
monomorphic — ONE registration shape per seam.

***

### WriteMiddleware

```go
type WriteMiddleware func(sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error)
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)


***

### MethodKind

```go
type MethodKind string
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MethodKind is the kind of operation a method hook runs around. The generated code names it in every
statement it issues ("User.find"); a relation read names none.

***

### MethodNext

```go
type MethodNext func(args ...any) (any, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MethodNext runs the rest of the method chain + the operation, resolving its result. A generated method
passes its hooks one argument, its [*MethodCall]; next(args…) yields the count of a count, else the
number of rows the statement returned or wrote, and what a hook passes to it is not read. A [MethodQuery]
hook gets (sql, params), and the statement it passes to next is the one that runs: next yields its [Rows].

***

### MethodHook

```go
type MethodHook func(model any, next MethodNext, args ...any) (any, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MethodHook is one method-level hook: `(model, next, args…)`. `model` is the operation's model (its name,
for a generated method); `args` are the operation's arguments. `next(args…)` runs the rest of the chain +
the operation; a hook that does not call it ends the operation with no row (a count with 0, a write with
0), or with those of [MethodCall.SetRows]. What a hook returns is not read by a generated method, but for the [Rows]
(nil: none) of a [MethodQuery] hook, which are the rows of the read.

***

### ExecuteFn

```go
type ExecuteFn func(state any, next ExecNext, sql string, args []any) (any, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

ExecuteFn is the ergonomic SQL-level hook body [MiddlewareConfig] carries: `(state, next, sql, args)`
(the v1 argument order — the TS `execute(next, sql, params)` with `this` = state as the leading
arg). It is generic over the seam result type via the [NewMiddleware] adaptation, so ONE body serves
both the read (rows) and write (run-summary) seams: it receives its per-scope `state` (nil if the
config declares none) and an `execNext` it calls with the (possibly rewritten) sql/args, and returns
whatever `execNext` returns (observe/rewrite/time) or a synthetic result (short-circuit).

***

### ExecNext

```go
type ExecNext func(sql string, args []any) (any, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

ExecNext is the terminal the ergonomic [ExecuteFn] delegates to (the rest of the chain + the
connection execute). Its result is [Rows] on the read seam / [RunInfo] on the write seam
(boxed as `any`); a middleware body passes it through (observe) or returns a different value
(short-circuit).

***

### MethodFn

```go
type MethodFn = MethodHook
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MethodFn is the method hook [MiddlewareConfig] carries — identical to [MethodHook].

***

### PostgresSSL

```go
type PostgresSSL MysqlSSL
```

Defined in: [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go)

PostgresSSL is the TLS of a PostgreSQL connection, with the fields of [MysqlSSL]. CA, Cert and Key are PEM;
a nil CA is the system's roots. The certificate and the host name it names are checked unless the field says
false.

***

### BCParamObject

```go
type BCParamObject []struct {
	Name	string
	Value	any
}
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

BCParamObject is an object given as a value, its fields in order.

***

### IsolationLevel

```go
type IsolationLevel int
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

IsolationLevel is one of the three portable SQL isolation levels the tx API exposes (matching the
v2 public surface). READ UNCOMMITTED is deliberately NOT offered — neither PG (which silently
upgrades it to READ COMMITTED) nor a correctness-minded default wants it, and omitting it keeps
the ports' enum identical. The value maps to the canonical SQL phrase via [IsolationLevel.Phrase].
The zero value [IsolationNone] means "no per-tx level requested" (the engine default; a bare
BEGIN) — Go has no Option type, so the enum carries an explicit unset variant.

#### Methods

##### Phrase()

```go
func (l IsolationLevel) Phrase() (string, error)
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

Phrase is the canonical SQL phrase for this level (e.g. `SERIALIZABLE`). Mirrors `isolationPhrase`.
Fails-closed on an unknown/unset level (a corrupt value must NOT silently run at the engine
default — that would hide a mis-set isolation), returning ("", err); [IsolationNone] is handled by
the callers (a bare BEGIN) and never reaches here.

###### Returns

`(string, error)`

## Variables

### DBModel

```go
var DBModel dbModel
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

DBModel is the entry point of the application code: [DBModel.SetConfig] once at startup, then the
generated functions called with the request's context, and [DBModel.Transaction] / [DBModel.WithWriter]
around the ones that must share a transaction or read from the writer.

SQL runs inside a connection scope: one connection per pool for a unit of work, opened by the first
statement that needs it and returned when the scope ends. Outside a scope a statement fails with
[SqlOutsideScopeError]. A call with the context of a net/http request runs in that request's scope, which
ends with the context; [Middleware.Run] gives a batch or a queue worker its scope; a transaction called
outside a scope is a scope of its own.

In a scope, statements run one at a time. SQL of a database that the scope issues while a transaction of
it runs belongs to that transaction, and a second transaction waits for the first. Once a database has
used its writer, the scope reads it from the writer until it ends.

***

### Middleware

```go
var Middleware middleware
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

Middleware gives the code that has no request — a batch job, a queue worker — its connection scope.

***

### KindConstraintViolation

```go
const KindConstraintViolation SqlFailureKind
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

UNIQUE/PK/CHECK/NOT NULL

***

### KindForeignKeyViolation

```go
const KindForeignKeyViolation SqlFailureKind
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

FK constraint

***

### KindRetryable

```go
const KindRetryable SqlFailureKind
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

BUSY/LOCKED (Policy: retry)

***

### KindDriverError

```go
const KindDriverError SqlFailureKind
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

anything else (loud, fail)

***

### KindWriteOutsideTransaction

```go
const KindWriteOutsideTransaction SqlFailureKind
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

A write outside a transaction, and one in [DBModel.WithWriter]: no SQL was issued.

***

### KindWriteInReadOnlyContext

```go
const KindWriteInReadOnlyContext SqlFailureKind
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)


***

### LimitContextFind

```go
const LimitContextFind LimitExceededContext
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)


***

### LimitContextRelation

```go
const LimitContextRelation LimitExceededContext
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)


***

### MethodFind

```go
const MethodFind MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodFindOne

```go
const MethodFindOne MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodFindByID

```go
const MethodFindByID MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodCount

```go
const MethodCount MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodCreate

```go
const MethodCreate MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodCreateMany

```go
const MethodCreateMany MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodUpdate

```go
const MethodUpdate MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodUpdateMany

```go
const MethodUpdateMany MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodDelete

```go
const MethodDelete MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)


***

### MethodQuery

```go
const MethodQuery MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MethodQuery runs around every read statement, after the hooks of its operation added their
conditions: those of find, findOne, findById and count, a relation read, and [RawQuery].

***

### Value

```go
const Value
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

a value of the type asked for

***

### Null

```go
const Null
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

NULL

***

### Missing

```go
const Missing
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

the statement has no such column

***

### WrongType

```go
const WrongType
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

a value of another type

***

### Version

```go
const Version
```

Defined in: [runtime.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/runtime.go)

Version is synced from package.json by scripts/sync-versions.mjs (Go = VCS tag, not a manifest
field, so this constant is the in-source mirror the CI tag check compares against).

***

### IsolationNone

```go
const IsolationNone IsolationLevel
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

IsolationNone requests NO per-transaction level (the engine default; a bare BEGIN). The zero
value, so an omitted TransactionOptions.Isolation naturally means "engine default".

***

### IsolationReadCommitted

```go
const IsolationReadCommitted
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

IsolationReadCommitted — a statement sees rows committed before it began (no dirty reads).

***

### IsolationRepeatableRead

```go
const IsolationRepeatableRead
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

IsolationRepeatableRead — a re-read inside one tx sees the SAME snapshot (no non-repeatable reads).

***

### IsolationSerializable

```go
const IsolationSerializable
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

IsolationSerializable — the strongest level; concurrent txs serialize (PG raises 40001 on write-skew).

## Functions

- [ConnectionOf](functions/ConnectionOf.md)
- [NewSQLDBPool](functions/NewSQLDBPool.md)
- [BuildRoutingConfig](functions/BuildRoutingConfig.md)
- [CloseAllPools](functions/CloseAllPools.md)
- [ContextForDBCtx](functions/ContextForDBCtx.md)
- [ContextForRoutingCtx](functions/ContextForRoutingCtx.md)
- [Commit](functions/Commit.md)
- [Rollback](functions/Rollback.md)
- [WithTransactionDecided](functions/WithTransactionDecided.md)
- [Transaction](functions/Transaction.md)
- [TransactionDecided](functions/TransactionDecided.md)
- [BindLeafTransport](functions/BindLeafTransport.md)
- [RunWithWriter](functions/RunWithWriter.md)
- [WithAmbientTransaction](functions/WithAmbientTransaction.md)
- [Now](functions/Now.md)
- [DateText](functions/DateText.md)
- [PageCount](functions/PageCount.md)
- [NumberText](functions/NumberText.md)
- [FractionKey](functions/FractionKey.md)
- [FractionKeyOf](functions/FractionKeyOf.md)
- [HexText](functions/HexText.md)
- [Numeral](functions/Numeral.md)
- [LikeText](functions/LikeText.md)
- [OpenPostgres](functions/OpenPostgres.md)
- [OpenMysql](functions/OpenMysql.md)
- [RunMethod](functions/RunMethod.md)
- [WithMiddlewareScope](functions/WithMiddlewareScope.md)
- [WithEmptyMiddlewareScope](functions/WithEmptyMiddlewareScope.md)
- [RegisterMiddleware](functions/RegisterMiddleware.md)
- [ClearMiddlewares](functions/ClearMiddlewares.md)
- [NewMiddleware](functions/NewMiddleware.md)
- [Logger](functions/Logger.md)
- [RawExecute](functions/RawExecute.md)
- [RawQuery](functions/RawQuery.md)
- [PgPoolFactory](functions/PgPoolFactory.md)
- [MysqlPoolFactory](functions/MysqlPoolFactory.md)
- [Query](functions/Query.md)
- [WriteSQL](functions/WriteSQL.md)
- [WriteReturning](functions/WriteReturning.md)
- [Writable](functions/Writable.md)
- [TakeLock](functions/TakeLock.md)
- [RunSQL](functions/RunSQL.md)
- [RunInTransaction](functions/RunInTransaction.md)
- [First](functions/First.md)
- [One](functions/One.md)
- [Concat](functions/Concat.md)
- [Batches](functions/Batches.md)
- [JsonText](functions/JsonText.md)
- [Tuples](functions/Tuples.md)
- [Firsts](functions/Firsts.md)
- [Seconds](functions/Seconds.md)
- [Distinct](functions/Distinct.md)
- [LoadedOneKeyed](functions/LoadedOneKeyed.md)
- [LoadedManyKeyed](functions/LoadedManyKeyed.md)
- [Held](functions/Held.md)
- [PairOf](functions/PairOf.md)
- [OneOf](functions/OneOf.md)
- [QueryRows](functions/QueryRows.md)
- [Related](functions/Related.md)
- [RelatedByText](functions/RelatedByText.md)
- [KeysToMatch](functions/KeysToMatch.md)
- [WithEqualKeys](functions/WithEqualKeys.md)
- [NewRows](functions/NewRows.md)
- [OpenSqlite](functions/OpenSqlite.md)
- [DefaultTransactionOptions](functions/DefaultTransactionOptions.md)
- [IsConnectionError](functions/IsConnectionError.md)

<!--@embedoc:end-->
