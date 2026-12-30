[API](../README.md) / Concat

# Function: Concat()

```go
func Concat[T any](_ context.Context, lists [][]T) ([]T, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Concat is the `concat` leaf: the rows of every list, one list after another; ONE list is returned as it is (no
copy), none is empty.

## Type Parameters

| Type Parameter |
| ------ |
| `T` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `lists` | `[][]T` |

## Returns

`([]T, error)`

