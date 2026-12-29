[API](../README.md) / mysql\_pool\_factory

# Function: mysql\_pool\_factory()

```python
def mysql_pool_factory() -> PoolFactory
```

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

A :data:`PoolFactory` for PyMySQL (MySQL): constructs a :class:`_ConnectionPool` of autocommit
PyMySQL connections sized to ``max_pool`` (the SOLE cap source) AT CONSTRUCTION, with MySQL
RETURNING emulation enabled (the Phase A ``MysqlDriver`` behavior). Connection params flow from the
config. Returns the :class:`ConnectionPool` adapter + closer. Mirrors the TS ``mysqlPoolFactory``.

NB: PyMySQL always turns TCP keepalive on for a TCP connection, so the ``keep_alive`` value has no effect on
the MySQL path. The SIZING — ``min_pool`` warm connections and the ``max_pool`` ceiling — is honored at
construction.

## Returns

`PoolFactory`

