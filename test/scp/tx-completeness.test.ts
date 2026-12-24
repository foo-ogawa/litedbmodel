/**
 * Phase B-1 (#81) — tx-completeness CONTRACT unit tests (the API-reference behavior the ports mirror).
 *
 * These pin the DIALECT-NEUTRAL, driver-agnostic pieces of the tx-completeness API defined in
 * `src/scp/tx-options.ts` + `src/scp/exec-context.ts`, plus the guard + nested + rollbackOnly + retry
 * behavior on an in-memory fake async pool (no live DB). The LIVE isolation + LIVE real-contention
 * retry proofs are in `test/integration/TxCompleteness.test.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  beginStatements,
  isolationPhrase,
  resolveTxOptions,
  isRetryableTxError,
  checkWriteAllowed,
  withReadOnly,
  sqlFailureOf,
  WriteOutsideTransactionError,
  WriteInReadOnlyContextError,
  withTransactionAsync,
  runGuardedAsync,
  runAsync,
  PooledAsyncContext,
  type AsyncConnection,
  type AsyncExecutionContext,
  type AsyncConnectionPool,
} from '../../src/scp';
import { isConnectionError } from '../../src/connection-errors';

// ── isolation-level → SQL (per dialect) ───────────────────────────────────────

describe('#81 isolation level → SQL mapping', () => {
  it('maps the three levels to canonical phrases', () => {
    expect(isolationPhrase('read committed')).toBe('READ COMMITTED');
    expect(isolationPhrase('repeatable read')).toBe('REPEATABLE READ');
    expect(isolationPhrase('serializable')).toBe('SERIALIZABLE');
  });

  it('postgres: the level rides BEGIN (one statement)', () => {
    expect(beginStatements('postgres')).toEqual(['BEGIN']);
    expect(beginStatements('postgres', 'serializable')).toEqual(['BEGIN ISOLATION LEVEL SERIALIZABLE']);
    expect(beginStatements('postgres', 'repeatable read')).toEqual(['BEGIN ISOLATION LEVEL REPEATABLE READ']);
  });

  it('mysql: a SET precedes a bare BEGIN (two statements — SET scopes only the next tx)', () => {
    expect(beginStatements('mysql')).toEqual(['BEGIN']);
    expect(beginStatements('mysql', 'repeatable read')).toEqual(['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'BEGIN']);
  });

  it('sqlite: an isolation request is a HARD ERROR (no per-tx level — not silently dropped)', () => {
    expect(beginStatements('sqlite')).toEqual(['BEGIN']); // no isolation ⇒ bare BEGIN, fine
    expect(() => beginStatements('sqlite', 'serializable')).toThrow(/SQLite does not support a per-transaction isolation level/);
  });
});

// ── option defaults (v1 parity) ───────────────────────────────────────────────

describe('#81 TransactionOptions defaults (v1 parity)', () => {
  it('applies retryOnError=true, retryLimit=3, retryDuration=200, rollbackOnly=false, useWriterAfterTransaction=true', () => {
    expect(resolveTxOptions()).toEqual({
      isolation: undefined,
      retryOnError: true,
      retryLimit: 3,
      retryDuration: 200,
      rollbackOnly: false,
      useWriterAfterTransaction: true,
    });
  });
  it('honors explicit overrides', () => {
    expect(resolveTxOptions({ retryLimit: 5, retryDuration: 50, rollbackOnly: true, isolation: 'serializable' })).toEqual({
      isolation: 'serializable',
      retryOnError: true,
      retryLimit: 5,
      retryDuration: 50,
      rollbackOnly: true,
      useWriterAfterTransaction: true,
    });
  });
  // #134 — the per-tx writer-after-tx override. Unset ⇒ true (defer to the GLOBAL sticky clock);
  // `false` ⇒ this tx's commit does not arm stickiness (v1 `DBModel.transaction` :3103/:3126).
  it('carries a per-transaction useWriterAfterTransaction override', () => {
    expect(resolveTxOptions({ useWriterAfterTransaction: false }).useWriterAfterTransaction).toBe(false);
    expect(resolveTxOptions({ useWriterAfterTransaction: true }).useWriterAfterTransaction).toBe(true);
  });
});

// ── retryable-error classification (per dialect codes + fallbacks) ─────────────

describe('#81 isRetryableTxError classification', () => {
  const mkErr = (msg: string, extra: Record<string, unknown> = {}): Error => Object.assign(new Error(msg), extra);

  it('PG serialization_failure (40001) + deadlock_detected (40P01) are retryable', () => {
    expect(isRetryableTxError(mkErr('could not serialize access', { code: '40001' }), isConnectionError)).toBe(true);
    expect(isRetryableTxError(mkErr('deadlock detected', { code: '40P01' }), isConnectionError)).toBe(true);
  });
  it('MySQL deadlock (1213) + lock-wait-timeout (1205) are retryable', () => {
    expect(isRetryableTxError(mkErr('Deadlock found', { errno: 1213 }), isConnectionError)).toBe(true);
    expect(isRetryableTxError(mkErr('Lock wait timeout exceeded', { errno: 1205 }), isConnectionError)).toBe(true);
  });
  it('connection errors are retryable', () => {
    expect(isRetryableTxError(mkErr('read ECONNRESET', { code: 'ECONNRESET' }), isConnectionError)).toBe(true);
  });
  it('a unique/constraint conflict is NOT retryable', () => {
    expect(isRetryableTxError(mkErr('duplicate key value violates unique constraint', { code: '23505' }), isConnectionError)).toBe(false);
  });
  it('a non-Error is not retryable', () => {
    expect(isRetryableTxError('nope', isConnectionError)).toBe(false);
  });
});

// ── a write needs a transaction open on the context it runs on ────────────────

describe('#81 write=tx guard (checkWriteAllowed)', () => {
  const ctx = new PooledAsyncContext(fakePool().pool);
  const other = new PooledAsyncContext(fakePool().pool);
  const inTx = <R>(fn: (tx: AsyncExecutionContext) => R) => withTransactionAsync(ctx, async (tx) => fn(tx));
  const failureOf = (operation: string, modelName: string): unknown => {
    try {
      return checkWriteAllowed(ctx, operation, modelName);
    } catch (e) {
      return e;
    }
  };

  it('outside a transaction it throws WriteOutsideTransactionError, which says what to do', () => {
    const failure = failureOf('INSERT', 'User') as WriteOutsideTransactionError;
    expect(failure).toBeInstanceOf(WriteOutsideTransactionError);
    expect(failure).toMatchObject({ operation: 'INSERT', modelName: 'User' });
    expect(failure.message).toBe('Write operation "INSERT" on User requires a transaction. Call it inside transaction().');
    expect(sqlFailureOf(failure)).toEqual({ kind: 'write_outside_transaction', code: '', cause: failure });
  });

  it('inside one it is allowed, on the context and on the one the body receives', () =>
    inTx((tx) => {
      expect(() => checkWriteAllowed(ctx, 'UPDATE')).not.toThrow();
      expect(() => checkWriteAllowed(tx, 'UPDATE')).not.toThrow();
    }));

  it("another context's transaction does not count", () => inTx(() => expect(() => checkWriteAllowed(other, 'UPDATE')).toThrow(WriteOutsideTransactionError)));

  it('in a read-only scope it throws WriteInReadOnlyContextError, inside a transaction too', async () => {
    for (const scoped of [inTx, (fn: () => unknown) => fn()]) {
      await scoped(() => withReadOnly(() => {
        const failure = failureOf('DELETE', 'Post');
        expect(failure).toBeInstanceOf(WriteInReadOnlyContextError);
        expect(sqlFailureOf(failure)).toEqual({ kind: 'write_in_read_only_context', code: '', cause: failure });
      }));
    }
  });

  it('a context of your own says itself whether a transaction is open', () => {
    const own = (inTransaction?: () => boolean) => ({ ...(inTransaction && { inTransaction }) }) as unknown as AsyncExecutionContext;
    expect(() => checkWriteAllowed(own(() => true), 'INSERT')).not.toThrow();
    for (const none of [own(() => false), own()]) expect(() => checkWriteAllowed(none, 'INSERT')).toThrow(WriteOutsideTransactionError);
  });
});

// ── An in-memory fake async pool to exercise nested / rollbackOnly / retry without a live DB ──

interface Recorded {
  readonly sql: string[];
  connections: number; // how many distinct connections were acquired
}

function fakePool(opts: { failFirstN?: number; failWith?: () => Error } = {}): { pool: AsyncConnectionPool; rec: Recorded } {
  const rec: Recorded = { sql: [], connections: 0 };
  let attemptOfFailingStmt = 0;
  const conn: AsyncConnection = {
    async execute(sql) {
      rec.sql.push(sql);
      return [];
    },
    async run(sql) {
      rec.sql.push(sql);
      // Fail the BODY write on the first N attempts (the retry proof).
      if (opts.failFirstN !== undefined && /insert|update|delete/i.test(sql)) {
        attemptOfFailingStmt++;
        if (attemptOfFailingStmt <= opts.failFirstN) throw (opts.failWith ?? (() => Object.assign(new Error('deadlock detected'), { code: '40P01' })))();
      }
      return { changes: 1, lastInsertRowid: 0 };
    },
  };
  const pool: AsyncConnectionPool = {
    async acquire() {
      rec.connections++;
      return conn;
    },
    async release() {
      /* no-op */
    },
  };
  return { pool, rec };
}

describe('#81 rollbackOnly (dry-run)', () => {
  it('runs the body, returns its result, but ROLLBACKs instead of COMMIT', async () => {
    const { pool, rec } = fakePool();
    const ctx = new PooledAsyncContext(pool);
    const result = await withTransactionAsync(
      ctx,
      async (txCtx) => {
        await runAsync(txCtx, 'INSERT INTO t VALUES (1)', []);
        return 'body-result';
      },
      { rollbackOnly: true },
      'postgres',
    );
    expect(result).toBe('body-result'); // body ran, result returned
    expect(rec.sql).toEqual(['BEGIN', 'INSERT INTO t VALUES (1)', 'ROLLBACK']); // ROLLBACK, no COMMIT
  });
});

describe('#81 nested transaction (join the outer — no new BEGIN/COMMIT)', () => {
  it('an inner withTransactionAsync joins the outer: ONE BEGIN/COMMIT, ONE connection', async () => {
    const { pool, rec } = fakePool();
    const ctx = new PooledAsyncContext(pool);
    await withTransactionAsync(
      ctx,
      async (txCtx) => {
        await runAsync(txCtx, 'INSERT INTO outer_t VALUES (1)', []);
        // Inner tx: must JOIN the outer (no BEGIN/COMMIT/new acquire).
        await withTransactionAsync(
          ctx,
          async (innerCtx) => {
            await runAsync(innerCtx, 'INSERT INTO inner_t VALUES (2)', []);
          },
          {},
          'postgres',
        );
      },
      {},
      'postgres',
    );
    // Exactly ONE BEGIN and ONE COMMIT; both inserts between them; ONE connection acquired.
    expect(rec.sql).toEqual(['BEGIN', 'INSERT INTO outer_t VALUES (1)', 'INSERT INTO inner_t VALUES (2)', 'COMMIT']);
    expect(rec.connections).toBe(1);
  });

  it('an inner-body error rolls back the WHOLE tx (nested join = one physical tx)', async () => {
    const { pool, rec } = fakePool();
    const ctx = new PooledAsyncContext(pool);
    await expect(
      withTransactionAsync(
        ctx,
        async (txCtx) => {
          await runAsync(txCtx, 'INSERT INTO outer_t VALUES (1)', []);
          await withTransactionAsync(ctx, async () => {
            throw new Error('inner boom');
          }, {}, 'postgres');
        },
        { retryOnError: false },
        'postgres',
      ),
    ).rejects.toThrow('inner boom');
    // The single physical tx ROLLBACKs (no COMMIT).
    expect(rec.sql).toEqual(['BEGIN', 'INSERT INTO outer_t VALUES (1)', 'ROLLBACK']);
    expect(rec.connections).toBe(1);
  });
});

describe('#81 tx retry (whole-tx re-run on a retryable error; fresh connection per attempt)', () => {
  it('a statement that failed inside a generated function is classified, and retried, by its own error', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01', severity: 'ERROR' });
    const generated = Object.assign(new Error("operation 'n0' failed under 'fail' policy: deadlock detected", { cause: deadlock }), { name: 'PlanFailure', code: 'OP_FAILED' });
    expect(sqlFailureOf(generated)).toMatchObject({ kind: 'retryable', code: '40P01', cause: deadlock });
    const { pool, rec } = fakePool({ failFirstN: 1, failWith: () => generated });
    const ctx = new PooledAsyncContext(pool);
    await withTransactionAsync(ctx, (tx) => runAsync(tx, 'INSERT INTO t VALUES (1)', []), { retryDuration: 1 }, 'postgres');
    expect(rec.sql).toEqual(['BEGIN', 'INSERT INTO t VALUES (1)', 'ROLLBACK', 'BEGIN', 'INSERT INTO t VALUES (1)', 'COMMIT']);
  });

  it('retries a deadlock and eventually succeeds, on a NEW connection each attempt', async () => {
    // Body write fails with a deadlock on attempt 1, succeeds on attempt 2.
    const { pool, rec } = fakePool({ failFirstN: 1 });
    const ctx = new PooledAsyncContext(pool);
    const result = await withTransactionAsync(
      ctx,
      async (txCtx) => {
        await runAsync(txCtx, 'INSERT INTO t VALUES (1)', []);
        return 'ok';
      },
      { retryLimit: 3, retryDuration: 1 },
      'postgres',
    );
    expect(result).toBe('ok');
    expect(rec.connections).toBe(2); // attempt 1 (deadlock) + attempt 2 (success) = 2 distinct acquires
    // BEGIN, failing INSERT, ROLLBACK (attempt 1); BEGIN, INSERT, COMMIT (attempt 2).
    expect(rec.sql).toEqual(['BEGIN', 'INSERT INTO t VALUES (1)', 'ROLLBACK', 'BEGIN', 'INSERT INTO t VALUES (1)', 'COMMIT']);
  });

  it('a NON-retryable error does NOT retry (one attempt, then throw)', async () => {
    const { pool, rec } = fakePool({ failFirstN: 99, failWith: () => Object.assign(new Error('unique violation'), { code: '23505' }) });
    const ctx = new PooledAsyncContext(pool);
    await expect(
      withTransactionAsync(ctx, async (txCtx) => { await runAsync(txCtx, 'INSERT INTO t VALUES (1)', []); }, { retryLimit: 5, retryDuration: 1 }, 'postgres'),
    ).rejects.toThrow('unique violation');
    expect(rec.connections).toBe(1); // NO retry
  });

  it('a retryable error that never clears exhausts retryLimit then throws', async () => {
    const { pool, rec } = fakePool({ failFirstN: 99 }); // deadlock every attempt
    const ctx = new PooledAsyncContext(pool);
    await expect(
      withTransactionAsync(ctx, async (txCtx) => { await runAsync(txCtx, 'INSERT INTO t VALUES (1)', []); }, { retryLimit: 3, retryDuration: 1 }, 'postgres'),
    ).rejects.toThrow('deadlock');
    expect(rec.connections).toBe(3); // retryLimit attempts, all failed
  });
});

describe('tx retry after a connection error takes only a connection that passed a SELECT 1 probe', () => {
  /** Connection 1 loses its connection inside the body; `dead` connections after it fail every statement. */
  function poolAfterFailover(dead: number) {
    const sql: string[] = [];
    const destroyed: number[] = [];
    let acquired = 0;
    const lost = (): Error => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
    const pool: AsyncConnectionPool = {
      async acquire() {
        const n = ++acquired;
        const conn: AsyncConnection & { n: number } = {
          n,
          async execute(s) {
            sql.push(`${n}:${s}`);
            if (n > 1 && n <= 1 + dead) throw lost();
            return [];
          },
          async run(s) {
            sql.push(`${n}:${s}`);
            if ((n === 1 && /insert/i.test(s)) || (n > 1 && n <= 1 + dead)) throw lost();
            return { changes: 1, lastInsertRowid: 0 };
          },
        };
        return conn;
      },
      async release(conn, destroy) {
        if (destroy) destroyed.push((conn as AsyncConnection & { n: number }).n);
      },
    };
    return { pool, sql, destroyed };
  }

  it('destroys the dead connections the pool still holds and runs the retry on a live one', async () => {
    const { pool, sql, destroyed } = poolAfterFailover(2);
    const result = await withTransactionAsync(
      new PooledAsyncContext(pool),
      async (txCtx) => { await runAsync(txCtx, 'INSERT INTO t VALUES (1)', []); return 'ok'; },
      { retryLimit: 3, retryDuration: 1 },
      'postgres',
    );
    expect(result).toBe('ok');
    expect(sql).toEqual([
      '1:BEGIN', '1:INSERT INTO t VALUES (1)', '1:ROLLBACK',
      '2:SELECT 1', '3:SELECT 1', '4:SELECT 1',
      '4:BEGIN', '4:INSERT INTO t VALUES (1)', '4:COMMIT',
    ]);
    expect(destroyed).toEqual([1, 2, 3]);
  });

  it('fails the attempt when retryLimit connections all fail the probe, and throws the probe error once attempts run out', async () => {
    const { pool, sql, destroyed } = poolAfterFailover(6);
    await expect(withTransactionAsync(
      new PooledAsyncContext(pool),
      async (txCtx) => { await runAsync(txCtx, 'INSERT INTO t VALUES (1)', []); },
      { retryLimit: 3, retryDuration: 1 },
      'postgres',
    )).rejects.toThrow('Connection terminated unexpectedly');
    // attempt 1 on connection 1; attempts 2 and 3 each probe retryLimit connections, none passes.
    expect(sql).toEqual([
      '1:BEGIN', '1:INSERT INTO t VALUES (1)', '1:ROLLBACK',
      '2:SELECT 1', '3:SELECT 1', '4:SELECT 1',
      '5:SELECT 1', '6:SELECT 1', '7:SELECT 1',
    ]);
    expect(destroyed).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe('#81 runGuardedAsync (guarded write seam)', () => {
  it('rejects a guarded write outside a tx, allows it inside', async () => {
    const { pool } = fakePool();
    const ctx = new PooledAsyncContext(pool);
    // Outside a tx → WriteOutsideTransactionError (before any SQL).
    await expect(runGuardedAsync(ctx, 'INSERT INTO t VALUES (1)', [], 'INSERT', 'T')).rejects.toThrow(WriteOutsideTransactionError);
    // Inside a tx → allowed.
    await withTransactionAsync(ctx, async (txCtx) => {
      await expect(runGuardedAsync(txCtx, 'INSERT INTO t VALUES (1)', [], 'INSERT', 'T')).resolves.toEqual({ changes: 1, lastInsertRowid: 0 });
    }, {}, 'postgres');
  });
});
