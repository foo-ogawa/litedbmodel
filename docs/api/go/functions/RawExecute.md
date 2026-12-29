[API](../README.md) / RawExecute

# Function: RawExecute()

```go
func RawExecute(ctx *ExecutionContext, sql string, args []any, opts RawExecuteOptions) (RawResult, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

RawExecute is the raw `execute(sql, args)` THROUGH the seam (design §4 D3): a registered SQL-level
middleware intercepts it, connection routing resolves the connection, and an ambient transaction (if
`ctx` is tx-scoped) applies — because it is the SAME [seamExecute] / [seamRun] seam the runtime uses, not a
direct db call. A row-returning statement (SELECT / … RETURNING / SHOW / PRAGMA / VALUES / WITH …
SELECT) runs [seamExecute]; a non-returning one runs [seamRun]. A row-returning statement takes the write
intent unless it is certainly read-only ([isReadOnlyStatement]: INSERT … RETURNING and SELECT … FOR
UPDATE go to the writer); `opts.Write` forces the write intent. Mirrors the TS rawExecute.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `*`[`ExecutionContext`](../classes/ExecutionContext.md) |
| `sql` | `string` |
| `args` | `[]any` |
| `opts` | [`RawExecuteOptions`](../classes/RawExecuteOptions.md) |

## Returns

`(`[`RawResult`](../classes/RawResult.md)`, error)`

