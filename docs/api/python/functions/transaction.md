[API](../README.md) / transaction

# Function: transaction()

```python
def transaction(ctx: ExecutionContext, fn: Callable[[], _T], options: Optional[TransactionOptions]=None, dialect_name: str='postgres', connection: Optional[str]=None) -> _T
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

**The public user-controlled transaction boundary** (#86, python port of the TS ``transaction``
/ rust ``transaction`` / go ``Transaction``) — the REAL transaction feature v2 was missing.
``transaction(ctx, fn, options?)`` opens ONE boundary the caller wraps around MULTIPLE arbitrary
operations so they commit or roll back TOGETHER. An application opens it on the configured database with
``DBModel.transaction`` and calls the generated methods inside::

    def rename():
        user = repo.find_unique(email="ann@example.com")
        repo.update(id=user.id, name="Anne")

    DBModel.transaction(rename)  # a transaction is a connection scope of its own

## What it does (v1 ``DBModel.transaction`` :2787 parity, on the SCP seam)

It acquires ONE owned connection (``driver.begin_tx`` with the isolation prelude), pins it into a
tx-scoped :class:`ExecutionContext` **propagated via** :data:`contextvars` (:func:`run_with_pinned_contexts`),
runs ``fn``, then COMMITs (or ROLLBACKs on a body error / ``options.rollback_only``), with the #81
retry loop (deadlock / serialization / connection error) wrapped around the WHOLE boundary — a
FRESH owned connection per attempt.

## The ambient-tx JOIN — how operations participate (the core #86 fix; python = contextvars)

``fn`` takes NO connection argument. Instead the pinned tx ctx lives in the ambient contextvar under
``ctx``'s owner (:func:`current_context`). Every operation ``fn`` issues on a ctx of that owner — a
write via the write seam (after :func:`check_write`), a read via the read seam — resolves that
ambient pinned ctx and runs its statements on THAT connection **without opening its own BEGIN/COMMIT** (the nested-join,
below). So N operations inside one ``transaction(fn)`` produce exactly ONE BEGIN + ONE COMMIT on
ONE connection. Outside a ``transaction(fn)`` the ambient pin is absent, so :func:`check_write` rejects a
bare write (:class:`WriteOutsideTransactionError`).

NESTED ``transaction()`` on a ctx of the same owner joins the outer (one physical BEGIN/COMMIT; an
inner error rolls back the WHOLE tx). Isolation/retry/rollback_only options on a nested call are
IGNORED (the outer owns them). Mirrors v1 ``DBModel.transaction`` :2794-2797. A nested
``transaction()`` on a ctx of ANOTHER owner (another database) opens and commits its own.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |  |
| `fn` | `Callable[[], _T]` |  |
| `options?` | `Optional[`[`TransactionOptions`](../classes/TransactionOptions.md)`]` | **Default** `None` |
| `dialect_name?` | `str` | **Default** `'postgres'` |
| `connection?` | `Optional[str]` | **Default** `None` |

## Returns

`_T`

