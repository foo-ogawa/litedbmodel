[API](../README.md) / NewSQLDBPool

# Function: NewSQLDBPool()

```go
func NewSQLDBPool(db *sql.DB, connectTimeoutMillis int) *SQLDBPool
```

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

NewSQLDBPool wraps a (constructed, sized) *sql.DB as a [connPool] whose checkouts are bounded by
connectTimeoutMillis (the C3 [ResolvedConnectionConfig.ConnectTimeoutMillis]; 0 ⇒ no limit).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `db` | `*sql.DB` |
| `connectTimeoutMillis` | `int` |

## Returns

`*`[`SQLDBPool`](../classes/SQLDBPool.md)

