[API](../README.md) / SqliteDriver

# Class: SqliteDriver

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

An in-process stdlib ``sqlite3`` driver implementing the :class:`Driver` seam.

This is the runnable conformance seam: it binds `?` placeholders positionally, so a
Postgres-tagged bundle's `$N` text is NOT what runs here — the exec/tx vectors run only the
SQLite-tagged bundles (the §10 promise: same IR + input → same RESULT regardless of dialect
text). PG/MySQL SQL-text conformance is proven on the render axis; live PG/MySQL execution is
the coordinated docker pass.

The connection may be the application's, as it opened it, and its settings are not changed: a write outside a
transaction is committed by itself, also where ``sqlite3`` puts it in a transaction of its own (its default
``isolation_level``). ``with conn:`` and ``conn.rollback()`` therefore do not undo such a write. In a
transaction the application started (``conn.execute("BEGIN")``), nothing is committed or rolled back for
it. With ``autocommit=False`` (Python 3.12) the connection is always in a transaction: commit with
``conn.commit()``; ``transaction()`` fails on it.

## Constructors

### constructor

```python
def __init__(self, conn: 'sqlite3.Connection') -> None
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `conn` | `'sqlite3.Connection'` |

#### Returns

`None`

## Methods

### in\_memory()

```python
def in_memory(cls, schema: Sequence[str]) -> 'SqliteDriver'
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `schema` | `Sequence[str]` |

#### Returns

`'SqliteDriver'`

***

### prepare()

```python
def prepare(self, sql: str) -> _SqlitePrepared
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `str` |

#### Returns

`_SqlitePrepared`

***

### execute()

```python
def execute(self, sql: str, params: Sequence[Any], spec: Optional[_ReadSpec]=None) -> WireRows
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

Run a row-returning statement: the driver is the connection its statements run on.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `str` |  |
| `params` | `Sequence[Any]` |  |
| `spec?` | `Optional[_ReadSpec]` | **Default** `None` |

#### Returns

`WireRows`

***

### run()

```python
def run(self, sql: str, params: Sequence[Any]) -> RunInfo
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `str` |
| `params` | `Sequence[Any]` |

#### Returns

[`RunInfo`](../classes/RunInfo.md)

***

### begin\_tx()

```python
def begin_tx(self) -> '_SqliteTxConnection'
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

Own the OWNED tx connection (§3). SQLite is single-connection, so the tx owns THE conn: every
tx statement runs on it. tx-control (BEGIN / COMMIT / ROLLBACK) is issued THROUGH the seam by the
combinator on THIS connection (Phase D / #95, middleware-visible) — the SAME single-conn
BEGIN…COMMIT bracket the pre-seam path ran, byte-identical (same literal statements, same conn).

SQLite has NO per-transaction isolation level; the Phase B contract loud-rejects an isolation
request for SQLite BEFORE it reaches here (:func:`isolation_prelude`), so the combinator issues a
bare BEGIN with no prelude on this path.

#### Returns

`'_SqliteTxConnection'`

***

### close()

```python
def close(self) -> None
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Returns

`None`

