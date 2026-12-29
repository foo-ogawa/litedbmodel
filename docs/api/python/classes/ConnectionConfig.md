[API](../README.md) / ConnectionConfig

# Class: ConnectionConfig

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

Per-connection database config (C3) — the knobs a pool is built with. Mirrors the TS
``ConnectionConfig`` (v1 ``DBConfig``/``DBHandler``): connection target + pool sizing +
per-statement/keepalive/session knobs. Every field is optional with a documented default; the
field names + defaults MATCH the other ports EXACTLY. This is a DATA contract — it describes how to
BUILD a pool; the actual psycopg / PyMySQL pool construction lives in the pool factories
(:func:`pg_pool_factory` / :func:`mysql_pool_factory`), which read these fields.

Fields:
  - ``driver``: ``'postgres'`` | ``'mysql'`` | ``'sqlite'`` (@default ``'postgres'``).
  - ``host`` / ``port`` / ``database`` / ``user`` / ``password``: connection target.
  - ``query_timeout``: per-statement timeout in MILLISECONDS → a session ``statement_timeout`` (PG)
    / ``max_execution_time`` (MySQL) so a runaway query is aborted by the SERVER. ``0``/absent ⇒
    no timeout (@default 0). NB the v2 contract is server-side ms so it fires uniformly across
    drivers (v1's ``queryTimeout`` was pg-client seconds).
  - ``keep_alive``: enable TCP keepalive on pooled connections (@default False).
  - ``keep_alive_initial_delay_millis``: ms before the first keepalive probe (@default 10000).
  - ``min_pool``: minimum pooled connections kept warm (@default 0).
  - ``max_pool``: maximum pooled connections (@default 10).
  - ``connect_timeout_millis``: upper bound in ms on getting a connection — opening a new one, and
    waiting for a free one when the pool is at ``max_pool``. ``0`` ⇒ no limit (@default 30000).
  - ``idle_timeout_millis``: ms an unused pooled connection stays open before it is closed
    (@default 10000).
  - ``search_path``: PG ``search_path`` set on each pooled connection at checkout (schema routing).
  - ``mysql``: the MySQL-only TLS and public key settings (:class:`~litedbmodel_runtime.driver.MysqlOptions`);
    on another driver, :func:`resolve_connection_config` fails.
  - ``charset``: MySQL connection charset (passed to ``pymysql.connect``, so PyMySQL escapes and
    encodes bound values in the same charset the server parses them in) / PG ``client_encoding``
    set on each pooled connection.

## Constructors

### constructor

```python
def __init__(self, driver: Optional[str]=None, host: Optional[str]=None, port: Optional[int]=None, database: Optional[str]=None, user: Optional[str]=None, password: Optional[str]=None, query_timeout: Optional[int]=None, keep_alive: Optional[bool]=None, keep_alive_initial_delay_millis: Optional[int]=None, min_pool: Optional[int]=None, max_pool: Optional[int]=None, search_path: Optional[str]=None, charset: Optional[str]=None, connect_timeout_millis: Optional[int]=None, idle_timeout_millis: Optional[int]=None, mysql: Optional[MysqlOptions]=None, postgres: Optional[PostgresOptions]=None) -> None
```

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `driver?` | `Optional[str]` | **Default** `None` |
| `host?` | `Optional[str]` | **Default** `None` |
| `port?` | `Optional[int]` | **Default** `None` |
| `database?` | `Optional[str]` | **Default** `None` |
| `user?` | `Optional[str]` | **Default** `None` |
| `password?` | `Optional[str]` | **Default** `None` |
| `query_timeout?` | `Optional[int]` | **Default** `None` |
| `keep_alive?` | `Optional[bool]` | **Default** `None` |
| `keep_alive_initial_delay_millis?` | `Optional[int]` | **Default** `None` |
| `min_pool?` | `Optional[int]` | **Default** `None` |
| `max_pool?` | `Optional[int]` | **Default** `None` |
| `search_path?` | `Optional[str]` | **Default** `None` |
| `charset?` | `Optional[str]` | **Default** `None` |
| `connect_timeout_millis?` | `Optional[int]` | **Default** `None` |
| `idle_timeout_millis?` | `Optional[int]` | **Default** `None` |
| `mysql?` | `Optional[`[`MysqlOptions`](../classes/MysqlOptions.md)`]` | **Default** `None` |
| `postgres?` | `Optional[`[`PostgresOptions`](../classes/PostgresOptions.md)`]` | **Default** `None` |

#### Returns

`None`

