[API](../README.md) / rawExecute

# Function: rawExecute()

```php
function rawExecute(ExecutionContext $ctx, string $sql, array $params = [], bool $write = false, ?string $db = null): RawResult
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Raw `execute(sql, params)` THROUGH the seam (design §4 D3): a registered SQL-level middleware
intercepts it, connection routing resolves the connection, and an ambient transaction (if the ctx is
tx-scoped) applies — because it is the SAME {@see execute()} / {@see run()} seam the ORM uses, not a
direct PDO call. A row-returning statement runs `execute`; a non-returning one runs `run`. A
row-returning statement takes the write intent (writer routing / tx connection) unless it is certainly
read-only ({@see isReadOnlyStatement()}: `INSERT … RETURNING` and `SELECT … FOR UPDATE` go to the
writer); `$write` forces the write intent; `$db` names the connection (null ⇒ the default). Mirrors the TS
`rawExecute`.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |  |
| `sql` | `string` |  |
| `params?` | `array` | **Default** `[]` |
| `write?` | `bool` | **Default** `false` |
| `db?` | `?string` | **Default** `null` |

## Returns

[`RawResult`](../classes/RawResult.md)

