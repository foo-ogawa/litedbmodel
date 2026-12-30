[API](../README.md) / LoadedManyKeyed

# Function: LoadedManyKeyed()

```go
func LoadedManyKeyed[P, C, K any, Q interface {
	*P
	own() *RowGroup
}](_ context.Context, parents []P, name string, children []C, childKeys []*K, keys []K) ([]P, error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

LoadedManyKeyed is the `loadedManyKeyed` leaf: [loaded] of the rows a method read together, for keys. childKeys is the key
each child is of.

## Type Parameters

| Type Parameter |
| ------ |
| `P` |
| `C` |
| `K` |
| `Q` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `parents` | `[]P` |
| `name` | `string` |
| `children` | `[]C` |
| `childKeys` | `[]*K` |
| `keys` | `[]K` |

## Returns

`([]P, error)`

