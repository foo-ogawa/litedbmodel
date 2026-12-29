[API](../README.md) / WithEqualKeys

# Function: WithEqualKeys()

```go
func WithEqualKeys[K, C any](_ context.Context, children []C, childKeys []*K, asked []K, equal []F__Pair[int64, K]) ([]F__Pair[K, C], error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

WithEqualKeys is the `withEqualKeys` leaf: [withEqualKeys], each child after its key. One without a key is of none.

## Type Parameters

| Type Parameter |
| ------ |
| `K` |
| `C` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `children` | `[]C` |
| `childKeys` | `[]*K` |
| `asked` | `[]K` |
| `equal` | `[]`[`F__Pair`](../classes/F__Pair.md)`[int64, K]` |

## Returns

`([]`[`F__Pair`](../classes/F__Pair.md)`[K, C], error)`

