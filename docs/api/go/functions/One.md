[API](../README.md) / One

# Function: One()

```go
func One[T any](_ context.Context, rows []T) (T, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

One is the `one` leaf: the first row; with none, an error.

## Type Parameters

| Type Parameter |
| ------ |
| `T` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `rows` | `[]T` |

## Returns

`(T, error)`

