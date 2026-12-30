[API](../README.md) / LimitExceededError

# Class: LimitExceededError

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

The SHARED cross-language runaway-prevention error (Phase E-2, epic #74; Python port of the TS
``LimitExceededError`` reference in ``src/scp/errors.ts``, #99).

Raised by the leaf transport's post-fetch guard when a ``hasMany`` relation batch (``context='relation'``) returns MORE rows than
the cap BAKED onto the portable artifact and carried in the leaf payload's guard record, so an
accidental missing-WHERE / N+1 pattern fails LOUD instead of loading an unbounded result. NOT a
:class:`SqlFailure` (a runaway guard is a litedbmodel-level policy error, carrying no ``SQLITE_*``
code — so the ``SQLITE_*``-keyed driver-error mapping (:func:`map_sqlite_error`) propagates it
unchanged). Byte-for-byte with the TS reference:

  - fields: ``limit`` (the cap), ``count`` (rows fetched), ``context`` (``'find'`` | ``'relation'``),
    ``model`` (the read model / the model that declares the relation), ``relation`` (the relation NAME, relation context);
  - message: ``Query limit exceeded: <where> returned <count-phrase> records, but limit is <limit>.
    This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher limit or use
    pagination.`` — ``find`` reports ``more than <limit>`` (the N+1 fetch only KNOWS the total
    exceeds the cap); ``relation`` reports ``<count>``, the cap + 1 (the read stops there too).

The ``.name`` attribute mirrors the JS ``Error.name`` (``'LimitExceededError'``) so the conformance
runner asserts the same ``expectedError`` shape across every language port (#100-103).

## Extends

- `Exception`

## Constructors

### constructor

```python
def __init__(self, limit: int, count: int, context: str, model: Optional[str]=None, relation: Optional[str]=None) -> None
```

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `limit` | `int` |  |
| `count` | `int` |  |
| `context` | `str` |  |
| `model?` | `Optional[str]` | **Default** `None` |
| `relation?` | `Optional[str]` | **Default** `None` |

#### Returns

`None`

## Methods

### check()

```python
def check(cls, limit: int, count: int, context: str, model: Optional[str]=None, relation: Optional[str]=None) -> None
```

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

The SHARED post-fetch runaway check (SSoT) — the ONE ``count > limit ⇒ raise`` primitive
the RELATION-context guard (the ``guard`` control field the emitter bakes) calls, so no path re-implements the
comparison or the error assembly (Python port of the rust ``LimitExceededError::check`` /
go ``CheckLimit`` SSoT). ``None`` (returns) when within the cap; raises otherwise.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `limit` | `int` |  |
| `count` | `int` |  |
| `context` | `str` |  |
| `model?` | `Optional[str]` | **Default** `None` |
| `relation?` | `Optional[str]` | **Default** `None` |

#### Returns

`None`

