[API](../README.md) / withTransactionDecided

# Function: withTransactionDecided()

```php
function withTransactionDecided(ExecutionContext $ctx, callable $body, array $before = [], array $after = [], int $checkAttempts = 0, bool &$committed = false, bool &$begun = true): mixed
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Run `$body` inside a transaction with **per-execution connection ownership** (§3, the concurrent-tx
fix). The general form: `$body` decides COMMIT vs ROLLBACK (see {@see TxDecision}); a thrown
exception from `$body` always rolls back and re-raises.

  0. NESTED: a transaction already open on `$ctx`'s owner ({@see outerTransaction()}) is JOINED —
     `$body` runs on the outer's tx ctx with no new connection and no BEGIN/COMMIT, so the inner body
     is part of the outer physical transaction (an inner error propagates and rolls back the WHOLE
     tx). The envelope is the outer's: `$before`/`$after` are not issued, and a ROLLBACK decision
     returns its value without rolling the outer back — the outer decides its own COMMIT/ROLLBACK
     (the TS `withTransactionAsync` ignores a nested `rollbackOnly`; go `TransactionDecided` returns a
     nested gate rollback's value the same way). Mirrors v1 `DBModel.transaction` :2794-2797;
  1. acquire ONE connection via {@see PdoDriver::beginTx()} — a {@see PdoTxConnection} (the tx's
     exclusive connection; BEGIN issued on it), the PHP analogue of v1 `PoolTransaction`;
  2. pin it into a tx-scoped {@see ExecutionContext} passed EXPLICITLY to `$body` so EVERY statement
     `$body` issues of the tx's own database resolves THAT connection via the seam — never a fresh one,
     and a statement naming a DIFFERENT database is rejected instead;
  3. run `$body($txCtx)` → COMMIT / ROLLBACK on the OWNED connection per the returned decision; on
     any thrown exception ROLLBACK (best-effort) and re-raise;
  4. **release the owned connection EXACTLY ONCE in a `finally`** (the SOLE releaser — the
     {@see PdoTxConnection} never self-releases). It is reset on the clean paths, and cleared
     (best-effort ROLLBACK) when poisoned — a body error, OR a COMMIT/ROLLBACK that itself threw
     (rare but real: a deferred-constraint violation at COMMIT). Without this `finally` a throwing
     COMMIT would leave the single `\PDO` stuck inside an open transaction — the #78 audit defect.

`$before` / `$after` carry the per-transaction isolation prelude (Phase B / #85 —
{@see \LiteDbModel\Runtime\isolationPrelude()}): MySQL's `SET` runs pre-BEGIN, PG's post-BEGIN.
Empty ⇒ a bare `BEGIN` (byte-identical to the Phase A path).

The tx-scoped ctx is ALSO pinned as the AMBIENT context of its owner ({@see TxAmbient}) for the
duration of `$body` — so an operation issued INSIDE the body on a ctx of the same owner (a leaf bound
to the outer ctx) still detects the tx via {@see currentContext()} and JOINs it, while a ctx of
another owner does not. This is the PHP analogue of the TS `runWithPinnedAsyncConnection(owner, …)`
(PHP is 1-req-1-process, so a process-scoped holder is the honest single-threaded equivalent).

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |  |
| `body` | `callable` |  |
| `before?` | `array` | isolation statements run BEFORE `BEGIN` (MySQL SET) **Default** `[]` |
| `after?` | `array` | isolation statements run AFTER `BEGIN` (PG SET) **Default** `[]` |
| `checkAttempts?` | `int` | **Default** `0` |
| `committed?` | `bool` | set when a failure comes after the COMMIT ran: the retry does not run the body again **Default** `false` |
| `begun?` | `bool` | **Default** `true` |

## Returns

`mixed`

