[API](../README.md) / TakeLock

# Function: TakeLock()

```go
func TakeLock(ctx context.Context, sql string, db *string) (int64, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

TakeLock is the `takeLock` leaf: it runs sql, which takes the lock a read of SQLite asks for, inside a transaction.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `sql` | `string` |
| `db` | `*string` |

## Returns

`(int64, error)`

