[API](../README.md) / RunSQL

# Function: RunSQL()

```go
func RunSQL(ctx context.Context, sql string, params []any, db *string) (int64, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

RunSQL is the `runSQL` leaf (`DBModel.execute` in a declaration) on the connection named db (nil ⇒ the default): the
number of its rows, which it drops.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `sql` | `string` |
| `params` | `[]any` |
| `db` | `*string` |

## Returns

`(int64, error)`

