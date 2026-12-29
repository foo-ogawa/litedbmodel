[API](../README.md) / WriteReturning

# Function: WriteReturning()

```go
func WriteReturning[T any](ctx context.Context, sql string, params []any, keys *F__WrittenKeys, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions, fields []Field, read func(*Reader) (T, error)) ([]T, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

WriteReturning is the `writeReturning` leaf: it runs the write through the row seam and makes a T of each row it wrote with
read: those of its RETURNING (keys nil), or, on MySQL, which has no RETURNING, the primary keys keys says.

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
| `keys` | `*`[`F__WrittenKeys`](../classes/F__WrittenKeys.md) |
| `call` | `string` |
| `lead` | `string` |
| `at` | `int64` |
| `paramsAt` | `int64` |
| `declared` | `*`[`F__ExecOptions`](../classes/F__ExecOptions.md) |
| `fields` | `[]`[`Field`](../classes/Field.md) |
| `read` | `func(*`[`Reader`](../classes/Reader.md)`) (T, error)` |

## Returns

`([]T, error)`

