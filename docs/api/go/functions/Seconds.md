[API](../README.md) / Seconds

# Function: Seconds()

```go
func Seconds[A, B any](_ context.Context, keys []F__Pair[A, B]) ([]B, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Seconds is the `seconds` leaf: the second value of each composite key, a [F__Pair] of a key of more than two values.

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

`([]B, error)`

