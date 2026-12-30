[API](../README.md) / WriteReturning

# Function: WriteReturning()

```go
func WriteReturning[T any](ctx context.Context, sql string, params []any, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions, fields []Field, read func(*Reader) (T, error)) ([]T, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

WriteReturning runs the write and decodes each row of its RETURNING clause.

## Type Parameters

| Type Parameter |
| ------ |
| `T` |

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

