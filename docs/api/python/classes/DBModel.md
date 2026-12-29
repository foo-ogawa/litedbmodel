[API](../README.md) / DBModel

# Class: DBModel

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

The application's entry points: :meth:`set_config` once at start-up, then the generated functions, with
:meth:`transaction` and :meth:`with_writer` where needed.

SQL runs inside a request scope (a request of a web application, ``Middleware.run``; a transaction is one by
itself). A write of a generated function runs inside a transaction; outside one it fails with
``WriteOutsideTransactionError``. A failed statement surfaces as the generated module's ``BehaviorError``
(``OP_FAILED``) with the ``SqlFailure`` / ``LimitExceededError`` as its cause.

## Methods

### set\_config()

```python
def set_config(config: Mapping[str, Any], options: Optional[Mapping[str, Any]]=None, **option_fields: Any) -> None
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

Configure the database, once at start-up. A second call REPLACES everything the first one set (the
connections, ``writer_config``, ``logger``); the databases ``create_db_base`` opened stay. ``config`` holds
the TypeScript ``DBConfig`` fields in snake_case (``driver``, ``host``, ``port``, ``database``,
``user``, ``password``, ``max``, ``min_pool``, ``timeout``, ``idle_timeout_millis``,
``query_timeout``, ``keep_alive``, ``keep_alive_initial_delay_millis``, ``search_path``,
``mysql``, ``postgres``); the options are the ``DBConfigOptions`` fields, as a dict or as keywords. The dialect
follows ``driver``. The configuration is process-wide. A field the ``driver`` cannot honor fails here; a
field this runtime does not know is ignored. ``mysql`` (MySQL only) holds the TLS and public key settings
(:class:`MysqlOptions`). ``postgres`` holds the TLS of PostgreSQL (:class:`PostgresOptions`); without
``postgres.ssl`` libpq reads ``PGSSLMODE``.

``max``, ``min_pool`` (warm connections), ``timeout`` (seconds) and ``idle_timeout_millis`` are the pool
ceiling, the warm floor, the wait for a connection and the idle close; ``query_timeout`` (seconds) is the
server-side statement timeout (PostgreSQL, MySQL); ``keep_alive`` / ``keep_alive_initial_delay_millis`` are
the TCP keepalive (PostgreSQL); ``search_path`` (PostgreSQL; the other drivers ignore it) is set
when a connection is made. Text goes in UTF-8. ``writer_config`` splits reads and writes; what it leaves out is ``config``'s.
``logger`` is a
:class:`LogReceiver` (a standard ``logging.Logger`` is one): it hears each statement (``debug``, ``SQL:
<sql>`` with the params), a failed statement (``error``, ``Query failed: <sql>``) and a connection that
failed to close (``error``). ``find_hard_limit`` and ``has_many_hard_limit`` have no setting: the limit
is fixed by the declaration the function is generated from.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `config` | `Mapping[str, Any]` |  |
| `options?` | `Optional[Mapping[str, Any]]` | **Default** `None` |
| `...**option_fields` | `Any` |  |

#### Returns

`None`

***

### create\_db\_base()

```python
def create_db_base(config: Mapping[str, Any], options: Optional[Mapping[str, Any]]=None, **option_fields: Any) -> 'DBBase'
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

Open another database. ``options["connection"]`` is its name — the name its statements carry — and
the base returned runs ``transaction`` and ``with_writer`` on it. The other options
are those of :meth:`set_config`; ``logger`` is not used here (the logger is the one of :meth:`set_config`).

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `config` | `Mapping[str, Any]` |  |
| `options?` | `Optional[Mapping[str, Any]]` | **Default** `None` |
| `...**option_fields` | `Any` |  |

#### Returns

`'DBBase'`

***

### transaction()

```python
def transaction(fn: Callable[[], _T], options: Optional[Mapping[str, Any]]=None, db: Optional[str]=None, **option_fields: Any) -> _T
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

Run ``fn`` in a transaction (one boundary: COMMIT, or ROLLBACK on an error) on the connection named
``db`` (``None`` ⇒ the default). ``options`` holds the TypeScript ``TransactionOptions`` fields in
snake_case (``isolation``, ``retry_on_error``, ``retry_limit``, ``retry_duration``, ``rollback_only``, ``connection``);
another field fails.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `fn` | `Callable[[], _T]` |  |
| `options?` | `Optional[Mapping[str, Any]]` | **Default** `None` |
| `db?` | `Optional[str]` | **Default** `None` |
| `...**option_fields` | `Any` |  |

#### Returns

`_T`

***

### in\_transaction()

```python
def in_transaction(db: Optional[str]=None) -> bool
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

Is this code in a :meth:`transaction` of the database named ``db`` (``None``: the default)? A transaction the
application began on its driver does not count, nor does one of another database. It never fails: outside a request,
and before :meth:`set_config`, it is ``False``.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `db?` | `Optional[str]` | **Default** `None` |

#### Returns

`bool`

***

### acquire\_connection()

```python
def acquire_connection() -> AcquiredConnection
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

Take the writer connection of the default database for the request scope, so that connections are taken in the order
of the calls. Give it to :meth:`transaction` as ``connection``, and end its use with ``release()``.

#### Returns

[`AcquiredConnection`](../classes/AcquiredConnection.md)

***

### get\_pool()

```python
def get_pool() -> Any
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

The pool the reads of the default database take their connections from, which its writes share unless a writer is
configured. A connection taken with its ``acquire()`` goes back with ``release(conn)``.

#### Returns

`Any`

***

### execute()

```python
def execute(sql: str, params: Sequence[Any]=(), db: Optional[str]=None) -> RawResult
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

Run a statement written by hand on the connection named ``db`` (``None`` ⇒ the default), and return its rows
and its row count. Its values are written ``?``, or ``$1`` on PostgreSQL. In a transaction it is part of it;
outside one it runs as well, a write too. A statement that may write goes to the writer.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `str` |  |
| `params?` | `Sequence[Any]` | **Default** `()` |
| `db?` | `Optional[str]` | **Default** `None` |

#### Returns

[`RawResult`](../classes/RawResult.md)

***

### query()

```python
def query(sql: str, params: Sequence[Any]=(), db: Optional[str]=None) -> Rows
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

The rows of :meth:`execute`, run inside the ``query`` hooks.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `str` |  |
| `params?` | `Sequence[Any]` | **Default** `()` |
| `db?` | `Optional[str]` | **Default** `None` |

#### Returns

`Rows`

***

### with\_writer()

```python
def with_writer(fn: Callable[[], _T]) -> _T
```

Defined in: [dbmodel.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/dbmodel.py)

Run ``fn`` with the reads of the default database on its writer (read-your-writes).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fn` | `Callable[[], _T]` |

#### Returns

`_T`

