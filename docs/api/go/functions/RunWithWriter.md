[API](../README.md) / RunWithWriter

# Function: RunWithWriter()

```go
func RunWithWriter[T any](ctx context.Context, body func(context.Context) (T, error), db *string) (T, error)
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

RunWithWriter is the `withWriter` leaf: [DBModel.WithWriter] of the connection named db (nil ⇒ the default),
yielding body's value.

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

## Returns

`(T, error)`

