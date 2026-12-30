[API](../README.md) / routedTransaction

# Function: routedTransaction()

```php
function routedTransaction(RoutingExecutionContext $ctx, callable $fn, ?TransactionOptions $options = null, string $dialectName = 'postgres', ?string $connection = null): mixed
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The C1/C2 routing-aware {@see transaction()} boundary. It runs the SAME Phase B public
{@see transaction()} (retry / isolation / nested-join / write=tx guard — UNCHANGED) but:

  - **C2 named-DB tx pin**: it acquires the tx's OWNED connection from the WRITER pool of the target
    connection (`$connection` name, or the default) — so a named-DB transaction runs ENTIRELY on that
    ONE pinned writer `\PDO`. The active-tx pin comes FIRST in `connectionFor`, so every UNNAMED
    in-body statement — read or write — runs on that ONE connection, and so does one naming THAT
    connection. One naming a DIFFERENT database is REJECTED ({@see assertTxDbAgrees()}): a transaction
    cannot span two databases, so running it on this one would be the wrong database, silently (#217).
  - **C1 the writer of the scope**: the request scope marks the database as writer-used, so reads issued AFTER the
    tx route to the writer pool until the scope ends (read-your-writes); the next scope starts on the reader.

It delegates to the base {@see transaction()} on a ctx whose base `driver()` is the target
connection's writer backing driver (so `withTransactionDecided` BEGINs on the right `\PDO`). Outside a request
scope, where the process is not one, the transaction is a request scope of its own ({@see ConnectionScope::within()}).

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | `RoutingExecutionContext` |  |
| `fn` | `callable` |  |
| `options?` | `?`[`TransactionOptions`](../classes/TransactionOptions.md) | **Default** `null` |
| `dialectName?` | `string` | **Default** `'postgres'` |
| `connection?` | `?string` | **Default** `null` |

## Returns

`mixed`

