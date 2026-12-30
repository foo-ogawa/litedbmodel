# litedbmodel API Reference (PHP)

<!--@embedoc:explanation id="DOC-94"-->
The public API of the PHP runtime (`LiteDbModel\Runtime`), generated from the sources by `npm run docs`.
<!--@embedoc:end-->

<!--@embedoc:api_index source="api_php"-->
## Enumerations

### IsolationLevel

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

The three portable SQL isolation levels the tx API exposes (matching the v2 public surface). READ
UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ COMMITTED)
nor a correctness-minded default wants it, and omitting it keeps the ports' enum identical. The
value maps to the canonical SQL phrase via {@see phrase()}.

#### Methods

##### phrase()

```php
public function phrase(): string
```

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

The canonical SQL phrase for this level (e.g. `SERIALIZABLE`). Mirrors `isolationPhrase`.

###### Returns

`string`

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="readcommitted"></a> `ReadCommitted` (static) | `'read committed'` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="repeatableread"></a> `RepeatableRead` (static) | `'repeatable read'` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="serializable"></a> `Serializable` (static) | `'serializable'` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |

## Classes

- [AcquiredConnection](classes/AcquiredConnection.md)
- [ConcurrentFiberError](classes/ConcurrentFiberError.md)
- [ConnectionConfig](classes/ConnectionConfig.md)
- [ResolvedConnectionConfig](classes/ResolvedConnectionConfig.md)
- [RoutingConfig](classes/RoutingConfig.md)
- [PoolCloser](classes/PoolCloser.md)
- [PdoPoolFactory](classes/PdoPoolFactory.md)
- [ConnectionSetup](classes/ConnectionSetup.md)
- [RoutingSetup](classes/RoutingSetup.md)
- [DBBase](classes/DBBase.md)
- [DBModel](classes/DBModel.md)
- [RunInfo](classes/RunInfo.md)
- [MiddlewareChain](classes/MiddlewareChain.md)
- [ExecutionContext](classes/ExecutionContext.md)
- [Context](classes/Context.md)
- [TxDecision](classes/TxDecision.md)
- [Leaves](classes/Leaves.md)
- [LimitExceededError](classes/LimitExceededError.md)
- [LiveDb](classes/LiveDb.md)
- [PgLivePdo](classes/PgLivePdo.md)
- [MethodCall](classes/MethodCall.md)
- [WhereCall](classes/WhereCall.md)
- [MiddlewareDescriptor](classes/MiddlewareDescriptor.md)
- [MiddlewareHandle](classes/MiddlewareHandle.md)
- [Middleware](classes/Middleware.md)
- [LogEntry](classes/LogEntry.md)
- [RawResult](classes/RawResult.md)
- [MysqlOptions](classes/MysqlOptions.md)
- [MysqlSsl](classes/MysqlSsl.md)
- [PostgresOptions](classes/PostgresOptions.md)
- [PostgresSsl](classes/PostgresSsl.md)
- [SqlFailure](classes/SqlFailure.md)
- [SqlOutsideScopeError](classes/SqlOutsideScopeError.md)
- [TransactionOptions](classes/TransactionOptions.md)
- [WriteOutsideTransactionError](classes/WriteOutsideTransactionError.md)
- [TransactionRolledBackError](classes/TransactionRolledBackError.md)
- [TransactionClosedError](classes/TransactionClosedError.md)
- [WriteInReadOnlyContextError](classes/WriteInReadOnlyContextError.md)

## Interfaces

- [PoolFactory](interfaces/PoolFactory.md)
- [LogReceiver](interfaces/LogReceiver.md)

## Functions

- [withWriter](functions/withWriter.md)
- [setConfig](functions/setConfig.md)
- [buildRoutingConfig](functions/buildRoutingConfig.md)
- [routingContext](functions/routingContext.md)
- [routedTransaction](functions/routedTransaction.md)
- [commit](functions/commit.md)
- [rollbackWith](functions/rollbackWith.md)
- [withTransactionDecided](functions/withTransactionDecided.md)
- [transaction](functions/transaction.md)
- [withMiddlewareScope](functions/withMiddlewareScope.md)
- [registerMiddleware](functions/registerMiddleware.md)
- [use\_](functions/use_.md)
- [createMiddleware](functions/createMiddleware.md)
- [runMethod](functions/runMethod.md)
- [Logger](functions/Logger.md)
- [rawExecute](functions/rawExecute.md)
- [rawQuery](functions/rawQuery.md)
- [clearMiddlewares](functions/clearMiddlewares.md)
- [isConnectionError](functions/isConnectionError.md)

<!--@embedoc:end-->
