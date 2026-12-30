[API](../README.md) / RunInTransaction

# Function: RunInTransaction()

```go
func RunInTransaction[T any](ctx context.Context, body func(context.Context) (T, error), db *string, options *F__TransactionOptions) (T, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

RunInTransaction is the `transaction` leaf: [DBModel.TransactionOn] on the connection named db (nil ⇒ the
default connection) with the options that are set, yielding body's value. A failure of body is returned
as it is.

## Type Parameters

| Type Parameter |
| ------ |
| `T` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `body` | `func(context.Context) (T, error)` |
| `db` | `*string` |
| `options` | `*`[`F__TransactionOptions`](../classes/F__TransactionOptions.md) |

## Returns

`(T, error)`

