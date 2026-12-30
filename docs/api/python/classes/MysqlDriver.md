[API](../README.md) / MysqlDriver

# Class: MysqlDriver

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

A live MySQL driver (PyMySQL, POOLED) implementing the :class:`Driver` seam.

Renders a `mysql`-tagged bundle → `?`; rewrites `?`→`%s` for PyMySQL. MySQL has NO `RETURNING`: a write
that returns the keys of its rows runs the plan it was generated with (:func:`_mysql_returning`). A bounded pool of
autocommit connections gives concurrent siblings distinct connections; the write-tx pins one.

## Extends

- `_PooledDriver`

## Methods

### connect()

```python
def connect(cls, *, host: str, port: int, user: str, password: str, dbname: str, pool_size: int=DEFAULT_POOL_SIZE, mysql: Optional[MysqlOptions]=None) -> 'MysqlDriver'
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
| `mysql?` | `Optional[`[`MysqlOptions`](../classes/MysqlOptions.md)`]` | **Default** `None` |

#### Returns

`'MysqlDriver'`

***

### from\_connection()

```python
def from_connection(conn: Any) -> Driver
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

The driver over a PyMySQL connection the application opened. It is not closed and its settings are not
changed. A statement outside a transaction is committed by itself, also where the connection is not in autocommit
(PyMySQL's default). In a transaction the application started, a statement is part of it, nothing is committed or
rolled back for it, and ``transaction()`` fails; not in autocommit, a statement of the application that reads or
writes a table starts one, a SELECT too. One thread uses the connection at a time.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `conn` | `Any` |

#### Returns

[`Driver`](../interfaces/Driver.md)

