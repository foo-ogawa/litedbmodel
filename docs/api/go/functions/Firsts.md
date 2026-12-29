[API](../README.md) / Firsts

# Function: Firsts()

```go
func Firsts[A, B any](_ context.Context, keys []F__Pair[A, B]) ([]A, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Firsts is the `firsts` leaf: the first value of each composite key, the array of a column as PostgreSQL takes them.

## Type Parameters

| Type Parameter |
| ------ |
| `A` |
| `B` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `keys` | `[]`[`F__Pair`](../classes/F__Pair.md)`[A, B]` |

## Returns

`([]A, error)`

