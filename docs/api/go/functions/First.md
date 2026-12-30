[API](../README.md) / First

# Function: First()

```go
func First[T any](_ context.Context, rows []T) (*T, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

First is the `first` leaf: the first row, or nil when there is none.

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

`(*T, error)`

