[API](../README.md) / with\_transaction\_decided

# Function: with\_transaction\_decided()

```python
def with_transaction_decided(ctx: ExecutionContext, body: Callable[['ExecutionContext'], TxDecision], before: Sequence[str]=(), after: Sequence[str]=(), check_attempts: int=0, saved: Callable[[], None]=lambda: None, begin_failed: Callable[[], None]=lambda: None) -> Any
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Run ``body`` inside a transaction with **per-execution connection ownership** (§3, the
concurrent-tx fix). This is the general form: ``body`` decides COMMIT vs ROLLBACK (see
:class:`TxDecision`); a raised exception from ``body`` always rolls back and re-raises.

  1. acquire + OWN ONE connection via :meth:`Driver.begin_tx` — a :class:`TxConnection` (the tx's
     exclusive connection), the Python analogue of v1 ``PoolTransaction``. **No tx-control is issued
     at acquire** (Phase D / #95): the connection is only owned here.
  2. pin it into a tx-scoped :class:`ExecutionContext` (and the ambient contextvar, under ``ctx``'s
     owner) so EVERY statement of the tx's own database resolves THAT connection via the seam — never a fresh
     pooled one, and a statement naming a DIFFERENT database is rejected instead;
  3. issue the isolation SET + ``BEGIN`` (``before`` → BEGIN → ``after``) THROUGH the seam
     (:func:`run` on the PINNED ctx) — so a registered middleware OBSERVES the runtime BEGIN (full TS
     parity, Phase D / #95). tx-control goes through the UNGUARDED :func:`run` seam (never
     with a :func:`check_write` before it), so it is EXEMPT from the write=tx guard (BEGIN/COMMIT/ROLLBACK/SET are not
     user writes). A prelude/BEGIN failure is a poisoned half-opened tx ⇒ destroy the connection;
  4. run ``body(tx_ctx)`` → ``COMMIT`` / ``ROLLBACK`` THROUGH the seam (again middleware-visible) per
     the returned decision; on any raised exception ROLLBACK (best-effort) and re-raise;
  5. **release the owned connection EXACTLY ONCE in a ``finally``** (the SOLE releaser — the
     :class:`TxConnection` never self-releases). It goes back to the pool on the clean paths, and
     is **destroyed** when the connection is poisoned — a body/BEGIN error, OR a COMMIT/ROLLBACK that
     itself raised (rare but real: a deferred-constraint violation or a dropped connection at
     COMMIT). Without this ``finally`` a raising COMMIT would leak the connection (the pool would
     shrink by one under repeated commit failures — the #78 audit defect).

``check_attempts`` is passed by the :func:`transaction` retry after a connection error: the attempt then
runs only on a connection that passed a ``SELECT 1`` probe (:meth:`ExecutionContext.begin_tx`). ``saved`` is called
when a failure comes after the COMMIT ran: the retry does not run the body again. ``begin_failed`` is called when the
BEGIN did not run.

``before`` / ``after`` carry the per-transaction isolation prelude (Phase B / #84 —
:func:`litedbmodel_runtime.tx_options.isolation_prelude`): MySQL's ``SET`` runs pre-BEGIN, PG's
post-BEGIN. Empty ⇒ a bare ``BEGIN`` (byte-identical to the Phase A path — SAME literal statements on
the SAME owned connection; only the ISSUE PATH moved to the seam so middleware sees them).

Concurrent calls (on distinct threads) each acquire a DISTINCT connection and pin it in their OWN
contextvar scope, so their writes never cross-talk — the isolation the shared-slot model (the
removed driver-global ``_writer``) violated. This mirrors the TS ``withTransactionAsync`` (#75) /
rust ``with_transaction_decided`` (#76) / go ``WithTransactionDecided`` (#77).

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |  |
| `body` | `Callable[['ExecutionContext'],`[`TxDecision`](../classes/TxDecision.md)`]` |  |
| `before?` | `Sequence[str]` | **Default** `()` |
| `after?` | `Sequence[str]` | **Default** `()` |
| `check_attempts?` | `int` | **Default** `0` |
| `saved?` | `Callable[[], None]` | **Default** `lambda: None` |
| `begin_failed?` | `Callable[[], None]` | **Default** `lambda: None` |

## Returns

`Any`

