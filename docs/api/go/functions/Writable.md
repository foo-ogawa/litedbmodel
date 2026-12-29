[API](../README.md) / Writable

# Function: Writable()

```go
func Writable(ctx context.Context, _ string, _ *string) (int64, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Writable is the `writable` leaf: it fails where a write does, outside a transaction.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `_` | `string` |
| `_` | `*string` |

## Returns

`(int64, error)`

