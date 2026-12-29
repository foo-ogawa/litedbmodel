[API](../README.md) / ConnectionOf

# Function: ConnectionOf()

```go
func ConnectionOf(conn *sql.Conn) *AcquiredConnection
```

Defined in: [acquired_connection.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/acquired_connection.go)

ConnectionOf is a connection the application took from its own *sql.DB, which it closes itself.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `conn` | `*sql.Conn` |

## Returns

`*`[`AcquiredConnection`](../classes/AcquiredConnection.md)

