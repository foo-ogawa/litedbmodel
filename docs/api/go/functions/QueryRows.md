[API](../README.md) / QueryRows

# Function: QueryRows()

```go
func QueryRows[T any, P interface {
	*T
	join(*rowGroup)
}](ctx context.Context, sql string, params []any, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions, fields []Field, read func(*Reader) (T, error)) ([]T, error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

QueryRows is [Query] for rows with relations: each has a reference to what they share for [Related].

## Type Parameters

| Type Parameter |
| ------ |
| `T` |
| `P` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `sql` | `string` |
| `params` | `[]any` |
| `call` | `string` |
| `lead` | `string` |
| `at` | `int64` |
| `paramsAt` | `int64` |
| `declared` | `*`[`F__ExecOptions`](../classes/F__ExecOptions.md) |
| `fields` | `[]`[`Field`](../classes/Field.md) |
| `read` | `func(*`[`Reader`](../classes/Reader.md)`) (T, error)` |

## Returns

`([]T, error)`

