[API](../README.md) / Driver

# Interface: Driver

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

The synchronous SQL-driver seam (mirrors the TS `SqliteDb`).

## Extends

- `Protocol`

## Methods

### prepare()

```python
def prepare(self, sql: str) -> PreparedStatement
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `str` |

#### Returns

`PreparedStatement`

***

### begin\_tx()

```python
def begin_tx(self) -> TxConnection
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

Acquire + OWN a :class:`TxConnection` for a transaction (per-execution connection ownership,
§3). The central seam's ``with_transaction`` pins the returned handle so every statement of the tx's own database in the
tx body runs on it, and issues the isolation SET + BEGIN/COMMIT/ROLLBACK THROUGH the seam on this
connection (Phase D / #95, middleware-visible) — this method only acquires the owned connection.
Empty prelude ⇒ a bare ``BEGIN`` (the Phase A behavior, byte-identical statements + connection).

#### Returns

`TxConnection`

