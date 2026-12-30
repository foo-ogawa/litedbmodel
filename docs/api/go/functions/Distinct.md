[API](../README.md) / Distinct

# Function: Distinct()

```go
func Distinct[K any](_ context.Context, keys []*K) ([]K, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Distinct is the `distinct` leaf: the keys, each once, without nil, in the order they appear.

## Type Parameters

| Type Parameter |
| ------ |
| `K` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `keys` | `[]*K` |

## Returns

`([]K, error)`

