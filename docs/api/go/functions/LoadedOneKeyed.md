[API](../README.md) / LoadedOneKeyed

# Function: LoadedOneKeyed()

```go
func LoadedOneKeyed[P, C, K any, Q interface {
	*P
	own() *RowGroup
}](_ context.Context, parent P, name string, children []C, key *K) (P, error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

LoadedOneKeyed is the `loadedOneKeyed` leaf: [loaded] of the one row a method read, whose key is key.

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
| `parent` | `P` |
| `name` | `string` |
| `children` | `[]C` |
| `key` | `*K` |

## Returns

`(P, error)`

