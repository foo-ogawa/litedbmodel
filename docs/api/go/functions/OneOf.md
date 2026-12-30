[API](../README.md) / OneOf

# Function: OneOf()

```go
func OneOf[C any](rows []C, err error) (*C, error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

OneOf is the first of the rows a relation has, nil when it has none.

## Type Parameters

| Type Parameter |
| ------ |
| `C` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `[]C` |
| `err` | `error` |

## Returns

`(*C, error)`

