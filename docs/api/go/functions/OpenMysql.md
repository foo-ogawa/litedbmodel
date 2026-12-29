[API](../README.md) / OpenMysql

# Function: OpenMysql()

```go
func OpenMysql(dsn string) (*sql.DB, error)
```

Defined in: [livedb.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/livedb.go)

OpenMysql opens a live MySQL via the "mysql-scp" driver. dsn e.g.
"user:pass@tcp(host:port)/db?multiStatements=false". Pool sized to the default plan concurrency.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `dsn` | `string` |

## Returns

`(*sql.DB, error)`

