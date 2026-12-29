[API](../README.md) / pg\_pool\_factory

# Function: pg\_pool\_factory()

```python
def pg_pool_factory() -> PoolFactory
```

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

A :data:`PoolFactory` for psycopg (PG): constructs a :class:`_ConnectionPool` of autocommit
psycopg connections sized to ``max_pool`` (the SOLE cap source), applying ``keep_alive`` (libpq
``keepalives`` — see the keep_alive-honesty note above) AT CONSTRUCTION. Connection params flow from
the config. Returns the :class:`ConnectionPool` adapter + closer. Mirrors the TS ``pgPoolFactory``.

``role`` is accepted for the reader/writer replica split; the caller may vary host per role via the
config it passes.

## Returns

`PoolFactory`

