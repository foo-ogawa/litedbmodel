[API](../README.md) / SqlFailure

# Class: SqlFailure

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

A mapped SCP failure: SCP `kind`, honored bc Policy Kind, the SQLite code, a message.

``wrapped`` retains the ORIGINAL concrete driver error (a live psycopg / PyMySQL error) when this
failure maps a live-DB driver error (Phase B / #84). :func:`map_sqlite_error` flattens the driver
error's TEXT into the message, but a text string is opaque to a TYPED classifier — so
:func:`litedbmodel_runtime.tx_options.is_retryable_tx_error`'s SQLSTATE/errno extraction (the
robust, driver-version-independent classifier) would be DEAD CODE unless the concrete error stays
reachable. ``wrapped`` (the go ``SqlFailure.Unwrap()`` analogue) re-exposes it so the classifier
traverses to ``err.sqlstate`` / ``err.args[0]`` even at COMMIT time (where a PG 40001 write-skew /
MySQL 1213 deadlock surfaces). ``None`` for a synthetically-constructed failure or an in-proc
SQLite error (which carries its own typed path via ``sqlite_code``). This attribute never touches
the byte-identical conformance surface (the corpus compares the encoded result, never the error
object). ``__cause__`` is set to the same driver error (``raise … from``-style) as a second
traversal path.

## Extends

- `Exception`

## Constructors

### constructor

```python
def __init__(self, kind: str, policy: str, sqlite_code: Optional[str], message: str, wrapped: Optional[BaseException]=None) -> None
```

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `kind` | `str` |  |
| `policy` | `str` |  |
| `sqlite_code` | `Optional[str]` |  |
| `message` | `str` |  |
| `wrapped?` | `Optional[BaseException]` | **Default** `None` |

#### Returns

`None`

