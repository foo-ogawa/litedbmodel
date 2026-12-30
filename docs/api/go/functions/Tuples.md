[API](../README.md) / Tuples

# Function: Tuples()

```go
func Tuples[A, B any](_ context.Context, keys []F__Pair[A, B]) (string, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Tuples is the `tuples` leaf: composite keys as a statement takes them, the JSON list of their tuples. A key of more
than two values is a [F__Pair] whose second value is one.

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

`(string, error)`

