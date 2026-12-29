[API](../README.md) / with\_writer

# Function: with\_writer()

```python
def with_writer(fn: Callable[[], Any], db: Optional[str]=None) -> Any
```

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

Run ``fn`` with the reads of the connection ``db`` (``None`` ⇒ the default connection) pinned to its
WRITER pool (mirror v1 ``DBModel.withWriter``): every read of that database ``fn`` issues resolves its
writer pool (read-your-writes without replication lag); the reads of the other databases keep their own
routing. Because this ALSO enters a READ-ONLY scope, ANY write inside ``fn`` that passes the write check
(``check_write``) raises :class:`WriteInReadOnlyContextError`. Nested :func:`with_writer` of the same
database is idempotent (already in its writer scope ⇒ just run ``fn``). Inside a transaction the
tx-owned connection already wins in ``connection_for``, so a :func:`with_writer` there is a no-op on
routing (matches v1).

The read-only (write-reject) half is entered by a bare read-only marker the write check
consults, AND — for every :class:`ExecutionContext` pinned in the current scope (one per owner) — by
pinning its read-only view under the same owner, so ``ambient_read_only()`` (which reads the pinned
ctxs) also sees the write-reject half and each owner keeps its own open transaction. v1's single
writerContext is BOTH the writer-routing and the read-only marker; both halves span the whole ``fn``
because the contextvars are per-scope. Called outside a request scope, it is a request scope itself (and
one inside a scope uses that scope's connection).

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `fn` | `Callable[[], Any]` |  |
| `db?` | `Optional[str]` | **Default** `None` |

## Returns

`Any`

