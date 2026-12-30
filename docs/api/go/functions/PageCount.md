[API](../README.md) / PageCount

# Function: PageCount()

```go
func PageCount(_ context.Context, clause string, count int64) (int64, error)
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

PageCount is the `pageCount` leaf: count, the value of a LIMIT or an OFFSET (clause). A negative one fails, before its
statement is sent.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `clause` | `string` |
| `count` | `int64` |

## Returns

`(int64, error)`

