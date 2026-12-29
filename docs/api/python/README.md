# litedbmodel API Reference (Python)

<!--@embedoc:explanation id="DOC-93"-->
The public API of the Python runtime (`litedbmodel_runtime`), generated from the sources by `npm run docs`.
<!--@embedoc:end-->

<!--@embedoc:api_index source="api_python"-->
## Enumerations

### IsolationLevel

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

The three portable SQL isolation levels the tx API exposes (matching the v2 public surface).
READ UNCOMMITTED is deliberately NOT offered — neither PG (which silently upgrades it to READ
COMMITTED) nor a correctness-minded default wants it, and omitting it keeps the ports' enum
identical. The value maps to the canonical SQL phrase via :meth:`phrase`.

#### Extends

- `Enum`

#### Methods

##### phrase()

```python
def phrase(self) -> str
```

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

The canonical SQL phrase for this level (e.g. ``SERIALIZABLE``). Mirrors `isolationPhrase`.

###### Returns

`str`

#### Enumeration Members

| Member | Value | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="read_committed"></a> `READ_COMMITTED` (static) | `'read committed'` |  | [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py) |
| <a id="repeatable_read"></a> `REPEATABLE_READ` (static) | `'repeatable read'` |  | [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py) |
| <a id="serializable"></a> `SERIALIZABLE` (static) | `'serializable'` |  | [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py) |

## Classes

- [LiteDBModelMiddleware](classes/LiteDBModelMiddleware.md)
- [ConnectionConfig](classes/ConnectionConfig.md)
- [RoutingConfig](classes/RoutingConfig.md)
- [ConnectionSetup](classes/ConnectionSetup.md)
- [DBModel](classes/DBModel.md)
- [RunInfo](classes/RunInfo.md)
- [SqliteDriver](classes/SqliteDriver.md)
- [PostgresSsl](classes/PostgresSsl.md)
- [PostgresOptions](classes/PostgresOptions.md)
- [PostgresDriver](classes/PostgresDriver.md)
- [MysqlSsl](classes/MysqlSsl.md)
- [MysqlOptions](classes/MysqlOptions.md)
- [MysqlDriver](classes/MysqlDriver.md)
- [SqlFailure](classes/SqlFailure.md)
- [LimitExceededError](classes/LimitExceededError.md)
- [TransactionClosedError](classes/TransactionClosedError.md)
- [TransactionRolledBackError](classes/TransactionRolledBackError.md)
- [ExecutionContext](classes/ExecutionContext.md)
- [TxDecision](classes/TxDecision.md)
- [AcquiredConnection](classes/AcquiredConnection.md)
- [MiddlewareDescriptor](classes/MiddlewareDescriptor.md)
- [MiddlewareHandle](classes/MiddlewareHandle.md)
- [Middleware](classes/Middleware.md)
- [LogEntry](classes/LogEntry.md)
- [RawResult](classes/RawResult.md)
- [TransactionOptions](classes/TransactionOptions.md)
- [WriteOutsideTransactionError](classes/WriteOutsideTransactionError.md)
- [SqlOutsideScopeError](classes/SqlOutsideScopeError.md)
- [WriteInReadOnlyContextError](classes/WriteInReadOnlyContextError.md)

## Interfaces

- [Driver](interfaces/Driver.md)
- [LogReceiver](interfaces/LogReceiver.md)

## Functions

- [with\_writer](functions/with_writer.md)
- [build\_routing\_config](functions/build_routing_config.md)
- [close\_all\_pools](functions/close_all_pools.md)
- [pg\_pool\_factory](functions/pg_pool_factory.md)
- [mysql\_pool\_factory](functions/mysql_pool_factory.md)
- [context\_for\_driver](functions/context_for_driver.md)
- [commit](functions/commit.md)
- [rollback](functions/rollback.md)
- [with\_transaction\_decided](functions/with_transaction_decided.md)
- [transaction](functions/transaction.md)
- [with\_leaf\_transport](functions/with_leaf_transport.md)
- [with\_middleware\_scope](functions/with_middleware_scope.md)
- [use](functions/use.md)
- [create\_middleware](functions/create_middleware.md)
- [Logger](functions/Logger.md)
- [raw\_execute](functions/raw_execute.md)
- [raw\_query](functions/raw_query.md)
- [clear\_middlewares](functions/clear_middlewares.md)
- [is\_connection\_error](functions/is_connection_error.md)

<!--@embedoc:end-->
