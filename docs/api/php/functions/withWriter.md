[API](../README.md) / withWriter

# Function: withWriter()

```php
function withWriter(callable $fn, ?ExecutionContext $ctx = null, ?string $db = null): mixed
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

Run `$fn` with the reads of the connection `$db` (`null` ⇒ the default connection) pinned to its WRITER
pool (mirror v1 `DBModel.withWriter` / the TS `withWriter`): every read of that database `$fn` issues
resolves its writer pool (read-your-writes without replication lag); the reads of the other databases keep
their own routing. Because this ALSO enters a read-only scope (via the ambient read-only ctx), ANY write
that passes the write check (`checkWrite`) inside `$fn` throws {@see WriteInReadOnlyContextError}. Nested
`withWriter` of the same database is idempotent (already in its writer scope ⇒ just run `$fn`). Inside a
transaction the tx-owned connection already wins in `connectionFor`, so a `withWriter` there is a no-op on
routing (matches v1).

The write-reject half rides the AMBIENT read-only ctx ({@see TxAmbient}): the outermost {@see withWriter()}
pins a read-only-scoped ctx for `$fn`'s duration so {@see checkWrite()} rejects a write. If
a ctx is passed explicitly, the read-only marker is derived from the ctx pinned for its owner (the
open transaction, so the scope keeps its connection) or from the ctx itself; without one it is
derived from every ctx already pinned in this scope. With neither, the writer scope still diverts
reads (the routing half), but there is no ambient ctx to mark read-only against. Pass `$ctx` to
guarantee the write-reject half fires.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `fn` | `callable` |  |
| `ctx?` | `?`[`ExecutionContext`](../classes/ExecutionContext.md) | **Default** `null` |
| `db?` | `?string` | **Default** `null` |

## Returns

`mixed`

