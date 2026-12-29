[API](../README.md) / OpenSqlite

# Function: OpenSqlite()

```go
func OpenSqlite(path string, opts SqliteOptions) (*sql.DB, error)
```

Defined in: [sqlite_open.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqlite_open.go)

OpenSqlite opens the SQLite database file at path (created if absent) with the PRAGMAs of opts applied
to every pooled connection, and verifies it with a Ping. The pool is sized to opts.MaxOpenConns
(default [defaultPoolSize]).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `path` | `string` |
| `opts` | [`SqliteOptions`](../classes/SqliteOptions.md) |

## Returns

`(*sql.DB, error)`

