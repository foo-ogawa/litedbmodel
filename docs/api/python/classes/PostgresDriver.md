[API](../README.md) / PostgresDriver

# Class: PostgresDriver

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

A live Postgres driver (psycopg 3, POOLED) implementing the :class:`Driver` seam.

Renders a `postgres`-tagged bundle → `$N`; rewrites `$N`→`%s` for psycopg. A bounded pool of
autocommit connections lets independent sibling relations run concurrently on distinct
connections; the write-tx pins one connection for its BEGIN…COMMIT span.

## Extends

- `_PooledDriver`

## Methods

### connect()

```python
def connect(cls, *, host: str, port: int, user: str, password: str, dbname: str, pool_size: int=DEFAULT_POOL_SIZE, postgres: Optional[PostgresOptions]=None) -> 'PostgresDriver'
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `host` | `str` |  |
| `port` | `int` |  |
| `user` | `str` |  |
| `password` | `str` |  |
| `dbname` | `str` |  |
| `pool_size?` | `int` | **Default** `DEFAULT_POOL_SIZE` |
| `postgres?` | `Optional[`[`PostgresOptions`](../classes/PostgresOptions.md)`]` | **Default** `None` |

#### Returns

`'PostgresDriver'`

***

### from\_connection()

```python
def from_connection(conn: Any) -> Driver
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

The driver over a psycopg connection the application opened. It is not closed and its settings are not
changed. A statement outside a transaction is committed by itself, also where the connection is not in
``autocommit`` (psycopg's default). In a transaction the application started, a statement is part of it, nothing
is committed or rolled back for it, and ``transaction()`` fails; not in ``autocommit``, any statement of the
application starts one, a SELECT too. One thread uses the connection at a time.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `conn` | `Any` |

#### Returns

[`Driver`](../interfaces/Driver.md)

