[API](../README.md) / WriteSQL

# Function: WriteSQL()

```go
func WriteSQL(ctx context.Context, sql string, params []any, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions) (int64, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

WriteSQL is the `writeSQL` leaf: it runs the write through the central run seam and returns the number of rows it wrote.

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

## Returns

`(int64, error)`

