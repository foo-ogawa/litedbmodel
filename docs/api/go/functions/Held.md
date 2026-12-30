[API](../README.md) / Held

# Function: Held()

```go
func Held[P, C, K any, Q interface {
	*P
	own() *RowGroup
}](_ context.Context, row P, name string, key *K, _ []Field, _ func(*Reader) (C, error)) ([]C, error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

Held is the children a method has read for the row of key, by [LoadedOneKeyed] or [LoadedManyKeyed]: they are made already.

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
| `row` | `P` |
| `name` | `string` |
| `key` | `*K` |
| `_` | `[]`[`Field`](../classes/Field.md) |
| `_` | `func(*`[`Reader`](../classes/Reader.md)`) (C, error)` |

## Returns

`([]C, error)`

