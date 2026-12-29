[API](../README.md) / is\_connection\_error

# Function: is\_connection\_error()

```rust
pub fn is_connection_error<E: SqlError>(error: &E) -> bool
```

Defined in: [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs)

Is `error` a broken/stale connection (retryable via reconnect)? A failure the database gave a number
([`SqlFailure::db_code`]) is decided by the number (PG SQLSTATE 57P01 admin_shutdown: the server ended
this connection — pg_terminate_backend, a shutdown, a failover — and answers the statement in flight
with it before closing); one without a number by a message/-code heuristic matching
`src/connection-errors.ts` (`isConnectionError`) — a dropped/reset/refused connection on the next
attempt reconnects on a fresh pooled connection. The failure of a generated function or of a transaction is read by its
causes.

## Type Parameters

| Type Parameter |
| ------ |
| `E` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `error` | `&E` |

## Returns

`bool`

