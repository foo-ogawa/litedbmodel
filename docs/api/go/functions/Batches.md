[API](../README.md) / Batches

# Function: Batches()

```go
func Batches[T any](_ context.Context, rows []T, by []int64, size int64) ([]F__Pair[T, []T], error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Batches is the `batches` leaf: rows in runs of size (0 ⇒ one run), each split by by, a number for each row, in the order
they first appear: the first row of each, and its rows. A negative number splits with its neighbours only.

## Type Parameters

| Type Parameter |
| ------ |
| `T` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `rows` | `[]T` |
| `by` | `[]int64` |
| `size` | `int64` |

## Returns

`([]`[`F__Pair`](../classes/F__Pair.md)`[T, []T], error)`

