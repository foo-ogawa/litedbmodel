[API](../README.md) / rawQuery

# Function: rawQuery()

```php
function rawQuery(ExecutionContext $ctx, string $sql, array $params = [], ?Registry $registry = null): array
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

{@see rawExecute()} for a statement whose rows are all it returns, run inside the `query` method hooks of
the current (or explicit `$registry`) scope (`$model` is `null`), which may pass another `$sql` / `$params` on.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |  |
| `sql` | `string` |  |
| `params?` | `array` | **Default** `[]` |
| `registry?` | `?Registry` | **Default** `null` |

## Returns

`array`

