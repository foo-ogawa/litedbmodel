[API](../README.md) / transaction

# Function: transaction()

```php
function transaction(ExecutionContext $ctx, callable $fn, ?TransactionOptions $options = null, string $dialectName = 'postgres'): mixed
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

**The public user-controlled transaction boundary** (#85, PHP port of the TS `transaction` / rust
`transaction` / go `Transaction` / python `transaction`) — the REAL transaction feature v2 was
missing. `transaction($ctx, $fn, $options?, $dialectName?)` opens ONE boundary the caller wraps
around MULTIPLE arbitrary operations so they commit or roll back TOGETHER. An application opens it on the
configured database with `DBModel::transaction()` and calls the generated methods inside:

```php
DBModel::transaction(static function () use ($repo): void {
    $user = $repo::findUnique('ann@example.com');
    $repo::update($user->id, 'Anne');
});
```

## What it does (v1 `DBModel.transaction` :2787 parity, on the SCP seam)

It acquires ONE owned connection ({@see PdoDriver::beginTx()} with the isolation prelude), pins it
into a tx-scoped {@see ExecutionContext} propagated via the AMBIENT holder ({@see TxAmbient}), runs
`$fn`, then COMMITs (or ROLLBACKs on a body error / `$options->rollbackOnly`), with the #81 retry
loop (deadlock / serialization / connection error) wrapped around the WHOLE boundary — a FRESH
owned connection per attempt.

## The ambient-tx JOIN — how operations participate (the core #86 fix; PHP = ambient holder)

`$fn` takes NO connection argument. Instead the pinned tx ctx lives in the ambient holder
({@see currentContext()}). Every operation `$fn` issues — a write via the write seam (after
{@see checkWrite()}), a read via the read seam — detects that ambient pinned ctx and runs
its statements on THAT connection **without opening its own BEGIN/COMMIT** (the nested-join). So N
operations inside one `transaction($fn)` produce exactly ONE BEGIN + ONE COMMIT on ONE connection.
Outside a `transaction($fn)` the ambient pin is absent, so {@see checkWrite()} rejects a bare write
({@see WriteOutsideTransactionError}).

NESTED `transaction()` joins the outer through {@see withTransactionDecided()} (one physical
BEGIN/COMMIT; an inner error rolls back the WHOLE tx). Isolation/retry/rollbackOnly options on a
nested call are IGNORED (the outer owns them; an isolation level SQLite cannot honor is still
rejected before anything runs). Mirrors v1 `DBModel.transaction` :2794-2797.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |  |
| `fn` | `callable` |  |
| `options?` | `?`[`TransactionOptions`](../classes/TransactionOptions.md) | **Default** `null` |
| `dialectName?` | `string` | **Default** `'postgres'` |

## Returns

`mixed`

