[API](../README.md) / is\_connection\_error

# Function: is\_connection\_error()

```python
def is_connection_error(error: BaseException) -> bool
```

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

Is ``error`` a broken/stale connection (retryable via reconnect)? A failure the database gave a
number (:func:`~litedbmodel_runtime.errors.error_number`) is decided by the number (PG SQLSTATE 57P01
admin_shutdown: the server ended this connection — pg_terminate_backend, a shutdown, a failover — and
answers the statement in flight with it before closing; MySQL 2006 / 2013: the server has gone away);
one without a number by a message heuristic matching ``src/connection-errors.ts``
(``isConnectionError``) plus the psycopg/PyMySQL connection-closed phrasings. A dropped/reset/refused
connection reconnects on the next attempt (a fresh pooled connection). Mirrors rust/go
``is_connection_error``.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `error` | `BaseException` |

## Returns

`bool`

