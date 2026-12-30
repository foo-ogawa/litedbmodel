[API](../README.md) / OpenPostgres

# Function: OpenPostgres()

```go
func OpenPostgres(dsn string) (*sql.DB, error)
```

Defined in: [livedb.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/livedb.go)

OpenPostgres opens a live Postgres via the pgx stdlib database/sql driver ($N native, RETURNING
native). dsn e.g. "postgres://user:pass@host:port/db?sslmode=disable". The pool is sized to the
default plan concurrency so parallel read-relation dispatch (bc#23) has connections to spend.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `dsn` | `string` |

## Returns

`(*sql.DB, error)`

