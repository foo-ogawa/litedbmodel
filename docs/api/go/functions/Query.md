[API](../README.md) / Query

# Function: Query()

```go
func Query[T any](ctx context.Context, sql string, params []any, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions, fields []Field, read func(*Reader) (T, error)) ([]T, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Query is the `query` leaf, a READ: it builds the statement from sql and the parts of declared, binds params, runs it
through the central seam on the bound context, and makes a T of each row with read. call / lead / at / paramsAt are
the per-kind middleware's constants. A failure of read is returned as it is, after the row cap is checked.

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

