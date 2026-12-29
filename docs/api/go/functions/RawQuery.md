[API](../README.md) / RawQuery

# Function: RawQuery()

```go
func RawQuery(ctx *ExecutionContext, sql string, args []any) ([]map[string]any, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

RawQuery is the raw `query(sql, args)` — [RawExecute] tagged as a `query` operation, so a `query`
method hook fires with (sql, args), the statement it passes to next is the one that runs, and the [Rows] it returns
(nil: none) are the result.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `*`[`ExecutionContext`](../classes/ExecutionContext.md) |
| `sql` | `string` |
| `args` | `[]any` |

## Returns

`([]map[string]any, error)`

