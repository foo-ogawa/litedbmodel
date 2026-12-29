/**
 * Phase A (#75) — CONCURRENT-TRANSACTION ISOLATION on live PG + MySQL (the key AC).
 *
 * Proves the per-execution connection ownership (`ExecutionContext` + `withTransactionAsync`, §3):
 * N transactions run CONCURRENTLY in ONE process on the SHARED runtime, each acquiring its OWN
 * pooled connection and pinning it in its OWN ALS scope. The assertions:
 *
 *   (1) ISOLATION — each tx's writes land ONLY in that tx; no row from tx A leaks into tx B's
 *       COMMIT and no interleaving corrupts the per-tx row set.
 *   (2) ATOMICITY (single-statement) — a tx whose sole INSERT collides on a PK ROLLBACKs; concurrent
 *       committing transactions are unaffected (their rows all present; the aborted worker's absent).
 *   (3) ATOMICITY (MULTI-statement) — a `createMany` that is 2 statements, whose 2nd fails: the 1st
 *       statement's write MUST be rolled back, and a concurrently-committed tx is unaffected. PG + MySQL.
 *
 * Requires live PG (:5433) + MySQL (:3307). Bring up: `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import mysql from 'mysql2/promise';
import { leafHandlersAsync, transaction, PooledAsyncContext, pgConnectionPool, mysqlConnectionPool } from '../../src/scp';
import { DBModel, closeAllPools, column, model, type ColumnsOf, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig } from '../helpers/setup';
import { request } from '../helpers/requests';


// ── Connection config (host-published docker ports; matches docker-compose.livedb.yml) ──
const PG = {
  host: process.env.TEST_DB_HOST || 'localhost',
  port: parseInt(process.env.TEST_DB_PORT || '5433', 10),
  database: process.env.TEST_DB_NAME || 'testdb',
  user: process.env.TEST_DB_USER || 'testuser',
  password: process.env.TEST_DB_PASSWORD || 'testpass',
  max: 16,
};
const MY = {
  host: process.env.TEST_MYSQL_HOST || '127.0.0.1',
  port: parseInt(process.env.TEST_MYSQL_PORT || '3307', 10),
  database: process.env.TEST_MYSQL_DB || 'testdb',
  user: process.env.TEST_MYSQL_USER || 'testuser',
  password: process.env.TEST_MYSQL_PASSWORD || 'testpass',
  allowPublicKeyRetrieval: true, // MySQL 8 default auth without TLS, against the local test server only
  connectionLimit: 16,
};

const ISO_TBL = 'scp_tx_iso';

/** `INSERT` one row in a transaction of its own, through the write leaf a generated module binds. */
function insertInTx(ctx: PooledAsyncContext, dialect: 'postgres' | 'mysql', id: number, worker: number, seq: number): Promise<bigint> {
  const { writeSQL } = leafHandlersAsync({ execAsync: ctx, dialect });
  return transaction(ctx, () => writeSQL(`INSERT INTO ${ISO_TBL} (id, worker, seq) VALUES (?, ?, ?)`, [id, worker, seq], 'T.create', '', 0, 0, null), {}, dialect);
}

let pgPool: Pool | undefined;
let myPool: mysql.Pool | undefined;

beforeAll(async () => {
  try {
    pgPool = new Pool(PG);
    await pgPool.query('SELECT 1');
  } catch (e) {
    throw new Error(`Postgres is required for the tx-isolation AC but is unreachable at ${PG.host}:${PG.port} — ${(e as Error).message}. Bring it up: npm run docker:livedb:up`);
  }
  try {
    myPool = mysql.createPool(MY);
    await myPool.query('SELECT 1');
  } catch (e) {
    throw new Error(`MySQL is required for the tx-isolation AC but is unreachable at ${MY.host}:${MY.port} — ${(e as Error).message}. Bring it up: npm run docker:livedb:up`);
  }
});

afterAll(async () => {
  await closeAllPools();
  await pgPool?.end().catch(() => undefined);
  await myPool?.end().catch(() => undefined);
}, 20000);

async function resetPg(): Promise<void> {
  await pgPool!.query(`DROP TABLE IF EXISTS ${ISO_TBL}`);
  await pgPool!.query(`CREATE TABLE ${ISO_TBL} (id INTEGER PRIMARY KEY, worker INTEGER NOT NULL, seq INTEGER NOT NULL)`);
}
async function resetMy(): Promise<void> {
  await myPool!.query(`DROP TABLE IF EXISTS ${ISO_TBL}`);
  await myPool!.query(`CREATE TABLE ${ISO_TBL} (id INT PRIMARY KEY, worker INT NOT NULL, seq INT NOT NULL)`);
}
// A `seq DEFAULT 0` variant so a heterogeneous createMany (group 1 = {id,worker,seq}, group 2 =
// {id,worker}) produces TWO valid INSERT statements — the multi-statement atomicity scenario.
async function resetPgDefault(): Promise<void> {
  await pgPool!.query(`DROP TABLE IF EXISTS ${ISO_TBL}`);
  await pgPool!.query(`CREATE TABLE ${ISO_TBL} (id INTEGER PRIMARY KEY, worker INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 0)`);
}
async function resetMyDefault(): Promise<void> {
  await myPool!.query(`DROP TABLE IF EXISTS ${ISO_TBL}`);
  await myPool!.query(`CREATE TABLE ${ISO_TBL} (id INT PRIMARY KEY, worker INT NOT NULL, seq INT NOT NULL DEFAULT 0)`);
}

/**
 * Run N transactions CONCURRENTLY, each a 2-INSERT tx with an `await` gap between the inserts to
 * force real overlap. Worker k writes rows (id=2k, worker=k, seq=0) then (id=2k+1, worker=k, seq=1).
 * Returns the full table, sorted by id.
 */
async function runConcurrentTxs(
  ctx: PooledAsyncContext,
  dialect: 'postgres' | 'mysql',
  n: number,
  readAll: () => Promise<{ id: number; worker: number; seq: number }[]>,
): Promise<{ id: number; worker: number; seq: number }[]> {
  await Promise.all(
    Array.from({ length: n }, (_, k) =>
      // Two single-statement txs per worker, one after the other with a yield between: N·2 transactions
      // overlap on the shared pool, and each BEGIN…COMMIT must stay on its own connection.
      request(async () => {
        expect(await insertInTx(ctx, dialect, 2 * k, k, 0)).toBe(1n);
        await new Promise((res) => setTimeout(res, 1)); // force interleave across workers
        expect(await insertInTx(ctx, dialect, 2 * k + 1, k, 1)).toBe(1n);
      }),
    ),
  );
  return (await readAll()).sort((a, b) => a.id - b.id);
}

function expectedRows(n: number): { id: number; worker: number; seq: number }[] {
  const out: { id: number; worker: number; seq: number }[] = [];
  for (let k = 0; k < n; k++) {
    out.push({ id: 2 * k, worker: k, seq: 0 });
    out.push({ id: 2 * k + 1, worker: k, seq: 1 });
  }
  return out;
}

const N = 8;

// @verifies FR-007-01
describe('Phase A #75 — concurrent-transaction isolation (per-execution connection ownership)', () => {
  it('PG: N concurrent transactions each land ONLY their own rows (no cross-talk)', async () => {
    await resetPg();
    const ctx = new PooledAsyncContext(pgConnectionPool(pgPool as never));
    const rows = await runConcurrentTxs(ctx, 'postgres', N, async () => {
      const r = await pgPool!.query(`SELECT id, worker, seq FROM ${ISO_TBL}`);
      return r.rows.map((x) => ({ id: Number(x.id), worker: Number(x.worker), seq: Number(x.seq) }));
    });
    expect(rows).toEqual(expectedRows(N));
  });

  it('MySQL: N concurrent transactions each land ONLY their own rows (no cross-talk)', async () => {
    await resetMy();
    const ctx = new PooledAsyncContext(mysqlConnectionPool(myPool as never));
    const rows = await runConcurrentTxs(ctx, 'mysql', N, async () => {
      const [r] = await myPool!.query(`SELECT id, worker, seq FROM ${ISO_TBL}`);
      return (r as Record<string, unknown>[]).map((x) => ({ id: Number(x.id), worker: Number(x.worker), seq: Number(x.seq) }));
    });
    expect(rows).toEqual(expectedRows(N));
  });

  it('PG: a gate-failed tx ROLLBACKs atomically; concurrent committed txs are unaffected', async () => {
    await resetPg();
    // Pre-seed the row that makes ONE worker's UNIQUE INSERT collide → its whole tx must ROLLBACK.
    await pgPool!.query(`INSERT INTO ${ISO_TBL} (id, worker, seq) VALUES (0, 999, 9)`);
    const ctx = new PooledAsyncContext(pgConnectionPool(pgPool as never));

    const outcomes = await Promise.all(
      Array.from({ length: N }, (_, k) =>
        // worker 0 collides on id=0 (pre-seeded) → PK violation → whole tx ROLLBACK + error.
        request(() => insertInTx(ctx, 'postgres', k, k, 0))
          .then((r) => ({ ok: true as const, r }))
          .catch((e) => ({ ok: false as const, e })),
      ),
    );

    // Worker 0 failed (PK collision, rolled back); workers 1..N-1 committed.
    expect(outcomes[0].ok).toBe(false);
    for (let k = 1; k < N; k++) expect(outcomes[k].ok).toBe(true);

    const r = await pgPool!.query(`SELECT id, worker FROM ${ISO_TBL} WHERE worker <> 999 ORDER BY id`);
    const got = r.rows.map((x) => ({ id: Number(x.id), worker: Number(x.worker) }));
    // The aborted worker 0's row is ABSENT (atomic rollback); every committed worker's row present.
    expect(got).toEqual(Array.from({ length: N - 1 }, (_, i) => ({ id: i + 1, worker: i + 1 })));
  });

  // ── (3) MULTI-STATEMENT atomicity ──
  //
  // A createMany whose rows name different columns is TWO INSERT statements (group 1 writes id 10,
  // group 2 collides on a pre-seeded PK). The 2nd statement's PK violation MUST roll back the 1st
  // statement's already-executed INSERT, and a concurrently-committed tx MUST be unaffected.

  async function multiStatementAtomicity(
    reset: () => Promise<void>,
    config: DBConfig,
    seed: (id: number, worker: number) => Promise<void>,
    readAll: () => Promise<{ id: number; worker: number }[]>,
  ): Promise<void> {
    await reset();
    // Pre-seed id=20 so the FAILING tx's SECOND statement (id=20) collides; its FIRST statement (id=10)
    // must NOT survive the rollback.
    await seed(20, 999);
    const sent: string[] = [];
    const Base = DBModel.createDBBase(config, { logger: { debug: (message) => sent.push(message), info: () => {}, warn: () => {}, error: () => {} } });
    @model(ISO_TBL)
    class RowModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.bigint() worker?: bigint;
      @column.bigint() seq?: bigint;
    }
    const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
    const inserts = () => sent.filter((s) => /^SQL: INSERT/i.test(s)).length;

    const [failOutcome, okOutcome] = await Promise.allSettled([
      request(() => Base.transaction(() => Row.createMany([[[Row.id, 10n], [Row.worker, 1n], [Row.seq, 7n]], [[Row.id, 20n], [Row.worker, 1n]]]))),
      request(() => Base.transaction(() => Row.create([[Row.id, 30n], [Row.worker, 2n], [Row.seq, 0n]]))),
    ]);

    // The failing tx must have thrown (PK collision on its 2nd statement) — NOT a silent partial commit.
    expect(failOutcome.status).toBe('rejected');
    // The concurrent tx committed.
    expect(okOutcome.status).toBe('fulfilled');
    // The createMany was two statements, and the create one: the failing tx did send its first INSERT.
    expect(inserts()).toBe(3);

    const rows = (await readAll()).filter((r) => r.worker !== 999).sort((a, b) => a.id - b.id);
    // id 10 (the failing tx's FIRST statement) is ROLLED BACK — cross-statement atomicity. id 30 (the
    // concurrent committed tx) is present and unaffected. id 20 stays only as the pre-seed (worker 999,
    // filtered out above).
    expect(rows).toEqual([{ id: 30, worker: 2 }]);
  }

  it('PG: a 2-statement tx whose 2nd statement fails rolls back the 1st (production-path atomicity); concurrent commit unaffected', async () => {
    await multiStatementAtomicity(
      resetPgDefault,
      pgConfig,
      async (id, worker) => void (await pgPool!.query(`INSERT INTO ${ISO_TBL} (id, worker, seq) VALUES ($1, $2, 0)`, [id, worker])),
      async () => (await pgPool!.query(`SELECT id, worker FROM ${ISO_TBL}`)).rows.map((x) => ({ id: Number(x.id), worker: Number(x.worker) })),
    );
  });

  it('MySQL: a 2-statement tx whose 2nd statement fails rolls back the 1st (production-path atomicity); concurrent commit unaffected', async () => {
    await multiStatementAtomicity(
      resetMyDefault,
      mysqlConfig,
      async (id, worker) => void (await myPool!.query(`INSERT INTO ${ISO_TBL} (id, worker, seq) VALUES (?, ?, 0)`, [id, worker])),
      async () => {
        const [r] = await myPool!.query(`SELECT id, worker FROM ${ISO_TBL}`);
        return (r as Record<string, unknown>[]).map((x) => ({ id: Number(x.id), worker: Number(x.worker) }));
      },
    );
  });
});
