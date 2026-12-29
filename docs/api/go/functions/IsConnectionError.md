[API](../README.md) / IsConnectionError

# Function: IsConnectionError()

```go
func IsConnectionError(err error) bool
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

IsConnectionError reports whether `err` is a broken/stale connection (retryable via reconnect). A
failure the database gave a number ([driverCode]) is decided by the number (PG SQLSTATE 57P01
admin_shutdown: the server ended this connection — pg_terminate_backend, a shutdown, a failover — and
answers the statement in flight with it before closing); one without a number by a message/-code
heuristic matching `src/connection-errors.ts` (`isConnectionError`) plus the go driver-closed
phrasings. A dropped/reset/refused connection reconnects on the next attempt (a fresh pooled
connection / *sql.Tx). database/sql's own sentinels (sql.ErrConnDone / driver.ErrBadConn) are also
treated as connection errors.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `err` | `error` |

## Returns

`bool`

