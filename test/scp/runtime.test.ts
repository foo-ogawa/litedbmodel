/**
 * What the statement functions (`src/scp/runtime.ts`) make of a statement before it meets the driver, over a
 * fake connection:
 *   - a key array binds as ONE param: MySQL/SQLite JSON-encoded, PostgreSQL a raw array;
 *   - the deferred PG cast resolves from the real keys (`::int[]`, v1 byte-parity) + `?`→`$N` render;
 *   - a write routes through the `run` seam and returns its summary;
 *   - the predicates a call skips are dropped, and the connection is the one the statement asks for.
 */

import { test, expect, aroundEach } from 'vitest';
import { exec, execSync, query, querySync, statement, type DynamicWherePlan, type StatementOptions } from '../../src/scp/runtime';
import { withAmbientContext } from '../../src/scp/scope';
import { statementsOn, syncStatementsOn, type SyncStatements } from '../helpers/statements';
import { LimitExceededError } from '../../src/scp/errors';
import {
  contextForConnection,
  PooledAsyncContext,
  withTransactionAsync,
  type SyncConnection,
  type AsyncConnection,
  type AsyncConnectionPool,
  type Rows,
  type RunInfo,
} from '../../src/scp/exec-context';
import { ConnectionRegistry, WriterStickyClock, withWriter } from '../../src/scp/connection-routing';
import { createMiddleware, use, withMiddlewareScope } from '../../src/scp/middleware';
import { Middleware } from '../../src/Middleware';

// Each test is one request: writer-sticky records the commit in the Middleware.run scope around it.
aroundEach(async (runTest) => {
  await Middleware.run(() => runTest());
});

interface Call { kind: 'execute' | 'executeSafe' | 'run'; sql: string; params: unknown[] }

function recordingConn(calls: Call[]): SyncConnection {
  const rows = (sql: string): Rows => {
    if (sql.includes('FROM posts')) return [{ id: 1, author_id: 10 }, { id: 2, author_id: 10 }, { id: 3, author_id: 20 }];
    if (sql.includes('FROM users')) return [{ id: 10, name: 'A' }, { id: 20, name: 'B' }];
    return [];
  };
  return {
    execute(sql, params) { calls.push({ kind: 'execute', sql, params: [...params] }); return rows(sql); },
    executeSafeIntegers(sql, params) { calls.push({ kind: 'executeSafe', sql, params: [...params] }); return rows(sql); },
    run(sql, params) { calls.push({ kind: 'run', sql, params: [...params] }); return { changes: 1, lastInsertRowid: 42 } as RunInfo; },
  };
}

/** One statement with everything it asks, sent the way generated code sends it. */
interface Sent extends Omit<StatementOptions, 'dialect'> { readonly sql: string; readonly params: readonly unknown[]; readonly where?: DynamicWherePlan }
function send({ sql, params, where, ...options }: Sent, rt: SyncStatements): Record<string, unknown>[] {
  const statement = rt.statement(sql, options);
  return where === undefined ? rt.query(statement, params) : rt.queryWhere(statement, params, where);
}

test('postgres: key array binds raw, deferred cast resolves to ::int[], placeholders render $N', () => {
  const calls: Call[] = [];
  const ctx = syncStatementsOn(contextForConnection(recordingConn(calls)), 'postgres');
  send(
    { sql: 'SELECT id, name FROM users WHERE id = ANY(?::@@PG_ARRAY_CAST@@)', params: [[10, 20]] },
    ctx,
  );
  expect(calls[0].sql).toContain('$1');
  expect(calls[0].sql).toContain('::int[]');
  expect(Array.isArray(calls[0].params[0])).toBe(true);
});

test('postgres: a composite key set binds as JSON even when EMPTY; an empty scalar key array binds raw', () => {
  const bound = (sql: string, params: unknown[]) => {
    const calls: Call[] = [];
    send({ sql, params }, syncStatementsOn(contextForConnection(recordingConn(calls)), 'postgres'));
    return calls[0].params;
  };
  const composite = 'SELECT 1 FROM t WHERE a = ? AND (b, c) IN (SELECT _t->>0, _t->>1 FROM json_array_elements(?::json) AS _t)';
  expect(bound(composite, [[], []])).toEqual([[], '[]']);
  expect(bound(composite, [[], [[1, 2]]])).toEqual([[], '[[1,2]]']);
  expect(bound('SELECT 1 FROM t WHERE a = ANY(?::int[])', [[]])).toEqual([[]]);
});

test('postgres: a deferred array cast infers the type of its values; an EMPTY list is left uncast', () => {
  const sql = (ids: unknown[]) => {
    const calls: Call[] = [];
    send({ sql: 'SELECT 1 FROM t WHERE x = ANY(?::@@PG_ARRAY_CAST@@)', params: [ids] }, syncStatementsOn(contextForConnection(recordingConn(calls)), 'postgres'));
    return calls[0].sql;
  };
  expect(sql([1])).toBe('SELECT 1 FROM t WHERE x = ANY($1::int[])');
  expect(sql([])).toBe('SELECT 1 FROM t WHERE x = ANY($1)');
});

test('write routes through the run seam and returns the affected summary', () => {
  const calls: Call[] = [];
  const ctx = syncStatementsOn(contextForConnection({ ...recordingConn(calls), inTransaction: true }), 'sqlite');
  const out = ctx.exec(ctx.statement('INSERT INTO users(id,name) VALUES (?,?)', { write: true }), [30, 'C']);
  expect(calls[0].kind).toBe('run');
  expect(out.changes).toBe(1n); // the summary is bc `int` on BOTH fields (the declared contract)
  expect(out.lastInsertRowid).toBe(42n);
});

// ── #151 the DYNAMIC (SKIP) WHERE — assembled by the runtime at EXECUTION time ─────────────────
//
// The fragment vocabulary is SQL text + params + a SKIP FLAG: every fragment is the SAME homogeneous
// struct `{ skipped, sql, params }`, and a skipped one is PRESENT with `skipped: true` (bc carries the
// per-call SKIP decision as DATA, never a `cond`-to-null variant element). The runtime drops the skipped
// fragments, joins the survivors, splices the clause at the WHERE position, and only THEN renders
// `?`→`$N` on the final SQL: the statement's shape is not known until the call, so it cannot be
// rendered at generate time. A bounded statement has no plan.

// @verifies FR-708
test('a SKIP plan assembles only the surviving fragments, at the WHERE position, before the tail', () => {
  const calls: Call[] = [];
  const ctx = syncStatementsOn(contextForConnection(recordingConn(calls)), 'sqlite');
  // With a plan the `sql` port is the statement's HEAD (it ends at the WHERE region) and the plan carries
  // what finishes it: `lead` (no static WHERE here ⇒ the clause OPENS one), the `tail` text and the
  // tail's own bound values. Nothing scans the statement to find the boundary (#198 / #202).
  const head = { sql: 'SELECT id, author_id FROM posts', params: [] };
  const tail = { lead: 'WHERE', tail: ' ORDER BY id ASC LIMIT 20', tailParams: [] };

  // The middle fragment is SKIPPED (`skipped: true`) — present with plausible sql/params, but dropped
  // by the runtime, so the surviving assembly is exactly `author_id = ? AND id >= ?`.
  send({ ...head, where: { frags: [{ skipped: false, sql: 'author_id = ?', params: [10] }, { skipped: true, sql: 'status = ?', params: ['draft'] }, { skipped: false, sql: 'id >= ?', params: [2] }], ...tail } }, ctx);
  expect(calls[0].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = ? AND id >= ? ORDER BY id ASC LIMIT 20');
  expect(calls[0].params).toEqual([10, 2]);

  // Every fragment skipped ⇒ no WHERE at all (head + tail is the statement exactly as compiled).
  send({ ...head, where: { frags: [{ skipped: true, sql: 'status = ?', params: ['draft'] }, { skipped: true, sql: 'author_id = ?', params: [99] }], ...tail } }, ctx);
  expect(calls[1].sql).toBe('SELECT id, author_id FROM posts ORDER BY id ASC LIMIT 20');
  expect(calls[1].params).toEqual([]);

  // No plan at all ⇒ the `sql` port is the WHOLE statement and passes through unchanged.
  send({ sql: 'SELECT id, author_id FROM posts ORDER BY id ASC LIMIT 20', params: [] }, ctx);
  expect(calls[2].sql).toBe('SELECT id, author_id FROM posts ORDER BY id ASC LIMIT 20');
});

test('#198 / #202 — the tail is TEXT the runtime appends: a nested tail and a quoted `?` cannot move the splice', () => {
  const calls: Call[] = [];
  const ctx = syncStatementsOn(contextForConnection(recordingConn(calls)), 'postgres');
  // A CTE that is a statement of its OWN — it carries a tail (` ORDER BY … LIMIT …`), a real WHERE and a
  // QUOTED ` WHERE ` — is entirely inside the HEAD, and the head's own WHERE region is where it ends. The
  // tail carries a QUOTED `?` beside the bound page. A lexical scan of the finished statement spliced
  // inside the CTE, read the quoted ` WHERE ` as a real one, and counted the quoted `?` as a bound slot.
  const head = {
    sql: "WITH d AS (SELECT id, author_id FROM posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 5) SELECT id, author_id FROM d",
    params: [],
  };
  send(
    {
      ...head,
      where: {
        frags: [{ skipped: false, sql: 'author_id = ?', params: [10] }],
        lead: 'WHERE',
        tail: " ORDER BY CASE WHEN status = '?' THEN 0 ELSE 1 END, id ASC LIMIT ?",
        tailParams: [3],
      },
    },
    ctx,
  );
  // The clause lands after the OUTER `FROM d` (the head's end) and OPENS a WHERE — the CTE's WHERE is
  // not the outer statement's. `?`→`$N` numbers only the REAL placeholders, so the quoted one stays text.
  expect(calls[0].sql).toBe(
    "WITH d AS (SELECT id, author_id FROM posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 5) SELECT id, author_id FROM d WHERE author_id = $1 ORDER BY CASE WHEN status = '?' THEN 0 ELSE 1 END, id ASC LIMIT $2",
  );
  // The survivor binds BEFORE the tail's own value, and the quoted `?` binds nothing.
  expect(calls[0].params).toEqual([10, 3]);
});

test('#192 — the survivors CONTINUE the statement\'s BOUNDED WHERE, binding between it and the page tail', () => {
  const calls: Call[] = [];
  const ctx = syncStatementsOn(contextForConnection(recordingConn(calls)), 'sqlite');
  // A MIXED read as the emitter now lowers it (CLAUDE.md §2): the bounded predicate IS the statement's
  // WHERE (static SQL + a main param), the page count binds after it, and ONLY the optional predicates
  // ride the plan.
  const head = {
    sql: 'SELECT id, author_id FROM posts WHERE author_id = ?',
    params: [10],
  };
  // `lead` is `AND` because the HEAD ends in a static WHERE — the emitter's SELECT builder decided that,
  // being the code that put the WHERE there. The page rides the plan's tail with its own bound count.
  const tail = { lead: 'AND', tail: ' ORDER BY id ASC LIMIT ?', tailParams: [20] };

  send({ ...head, where: { frags: [{ skipped: false, sql: 'status = ?', params: ['live'] }, { skipped: false, sql: 'id >= ?', params: [2] }], ...tail } }, ctx);
  // ONE WHERE — the survivors continue the bounded one with ` AND `, at the position it ends…
  expect(calls[0].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = ? AND status = ? AND id >= ? ORDER BY id ASC LIMIT ?');
  // …and their params bind at the slot their own `?`s occupy: after the bounded value, before the count.
  expect(calls[0].params).toEqual([10, 'live', 2, 20]);

  // A skipped fragment is dropped from BOTH the text and the binding.
  send({ ...head, where: { frags: [{ skipped: true, sql: 'status = ?', params: [null] }, { skipped: false, sql: 'id >= ?', params: [2] }], ...tail } }, ctx);
  expect(calls[1].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = ? AND id >= ? ORDER BY id ASC LIMIT ?');
  expect(calls[1].params).toEqual([10, 2, 20]);

  // EVERY fragment skipped ⇒ the emitted statement runs exactly as it was compiled (bounded WHERE and all).
  send({ ...head, where: { frags: [{ skipped: true, sql: 'status = ?', params: [null] }, { skipped: true, sql: 'id >= ?', params: [null] }], ...tail } }, ctx);
  expect(calls[2].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = ? ORDER BY id ASC LIMIT ?');
  expect(calls[2].params).toEqual([10, 20]);
});

test('`?`→`$N` is rendered AFTER the SKIP assembly, so the numbering follows the FINAL statement', () => {
  const calls: Call[] = [];
  const ctx = syncStatementsOn(contextForConnection(recordingConn(calls)), 'postgres');
  const head = { sql: 'SELECT id, author_id FROM posts', params: [] };
  const tail = { lead: 'WHERE', tail: ' ORDER BY id ASC', tailParams: [] };

  send({ ...head, where: { frags: [{ skipped: false, sql: 'author_id = ?', params: [10] }, { skipped: false, sql: 'id >= ?', params: [2] }], ...tail } }, ctx);
  expect(calls[0].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = $1 AND id >= $2 ORDER BY id ASC');

  // The SAME plan with the first fragment skipped renumbers — proof the render cannot happen earlier.
  send({ ...head, where: { frags: [{ skipped: true, sql: 'author_id = ?', params: [10] }, { skipped: false, sql: 'id >= ?', params: [2] }], ...tail } }, ctx);
  expect(calls[1].sql).toBe('SELECT id, author_id FROM posts WHERE id >= $1 ORDER BY id ASC');
  expect(calls[1].params).toEqual([2]);
});

test('the relation guard trips on the RAW child rows, and an uncapped statement is never checked', () => {
  const calls: Call[] = [];
  const ctx = syncStatementsOn(contextForConnection(recordingConn(calls)), 'sqlite');
  const base = { sql: 'SELECT id, author_id FROM posts', params: [] };

  // 3 child rows > cap 2 ⇒ the runtime throws with the relation-context fields and the EXACT batch
  // total (the batch is fetched in full — v1 `_selectForRelation` parity, no `LIMIT cap + 1` here).
  // The cap rides as the OPTIONAL single `guard` port — the resolved relation cap.
  expect(() => send({ ...base, guard: { limit: 2, model: 'posts', relation: 'posts' } }, ctx)).toThrow(LimitExceededError);
  try {
    send({ ...base, guard: { limit: 2, model: 'posts', relation: 'posts' } }, ctx);
  } catch (e) {
    const err = e as LimitExceededError;
    expect([err.limit, err.count, err.context, err.model, err.relation]).toEqual([2, 3, 'relation', 'posts', 'posts']);
  }

  // Within the cap, and with no guard at all, the rows come back untouched.
  expect(send({ ...base, guard: { limit: 3, model: 'posts', relation: 'posts' } }, ctx)).toHaveLength(3);
  expect(send(base, ctx)).toHaveLength(3);
});

// #207 — the runtime hands the seam ONE StatementIntent, derived from the statement's RUN MODE, and the
// routing layer resolves the CONNECTION from it (`resolvePool`: write ⇒ writer). The branch that picks
// the SEAM is a different question: a RETURNING write runs on the ROW seam (`execute`) yet is still a
// write. Deriving the intent from the branch instead sent `INSERT … RETURNING` to the READ REPLICA.
// The single-pool conformance setup cannot see this (every intent returns the same pool), so the gate
// SPLITS reader and writer and records which pool served each statement — the TS leg of the five.
test('#207 — the RUN MODE, not the seam branch, picks the pool: a RETURNING write goes to the WRITER', async () => {
  const log: string[] = [];
  // A recording pool over a canned connection: the label is pushed on ACQUIRE, which is where
  // `PooledAsyncContext.connectionFor` reaches a pool after `resolvePool` has chosen it.
  const recording = (label: string): AsyncConnectionPool => ({
    async acquire(): Promise<AsyncConnection> {
      log.push(label);
      return {
        async execute(): Promise<Rows> {
          return [{ id: 1 }];
        },
        async run(): Promise<RunInfo> {
          return { changes: 1, lastInsertRowid: 7 } as RunInfo;
        },
      };
    },
    async release(): Promise<void> {},
  });
  const routing = {
    registry: ConnectionRegistry.fromDefault({ reader: recording('reader'), writer: recording('writer') }).build(),
    sticky: new WriterStickyClock({ useWriterAfterTransaction: false }),
  };
  const exec = new PooledAsyncContext(routing);
  const rt = statementsOn(exec, 'postgres');
  // One transaction per write: its connection is the one the write runs on.
  const insert = rt.statement('INSERT INTO users (name) VALUES (?) RETURNING id', { write: true });
  const call = <T>(send: () => Promise<T>) => withTransactionAsync(exec, send);

  // A plain READ → the READER.
  await rt.query(rt.statement('SELECT id FROM users'), []);
  expect(log).toEqual(['reader']);

  // A RETURNING write → the WRITER, even though it runs on the ROW seam. This is the #207 case: with
  // the intent taken from the branch it landed on the reader above.
  const returning = await call(() => rt.query(insert, ['A']));
  expect(log).toEqual(['reader', 'writer']);
  // …and it really did take the ROW seam (the rows, not the `{changes,lastInsertRowid}` summary) —
  // so the two decisions are proven INDEPENDENT, not accidentally aligned.
  expect(returning).toEqual([{ id: 1 }]);

  // A NON-returning write → the WRITER too (the half that was already right stays right).
  const summary = await call(() => rt.exec(insert, ['A']));
  expect(log).toEqual(['reader', 'writer', 'writer']);
  expect(summary).toEqual({ changes: 1n, lastInsertRowid: 7n });
});

// #215 — a covered-plane transaction is the runtime's ONE transaction: it acquires from the WRITER
// pool, PINS that connection for the whole body, issues its tx-control THROUGH the seam (so a
// registered middleware sees BEGIN/COMMIT) and arms writer-sticky on COMMIT. TS gets all four from
// `withTransactionAsync`, which is why it is the reference — go and rust each ran a private BEGIN/
// COMMIT beside the central one and lost some of them. The single-pool conformance/livedb setups
// cannot tell (reader IS writer there), so the gate SPLITS the pair — the TS leg of the five.
test('#215 — a covered transaction opens on the WRITER, pins its body, and is seam-visible', async () => {
  const pools: string[] = [];
  const seen: string[] = [];
  let clock = 1_000_000;
  const recording = (label: string): AsyncConnectionPool => ({
    async acquire(): Promise<AsyncConnection> {
      pools.push(label);
      return {
        async execute(): Promise<Rows> {
          return [{ id: 1 }];
        },
        async run(): Promise<RunInfo> {
          return { changes: 1, lastInsertRowid: 7 } as RunInfo;
        },
      };
    },
    async release(): Promise<void> {},
  });
  const routing = {
    registry: ConnectionRegistry.fromDefault({ reader: recording('reader'), writer: recording('writer') }).build(),
    sticky: new WriterStickyClock({ useWriterAfterTransaction: true, writerStickyDuration: 5000, now: () => clock }),
  };
  const ctx = new PooledAsyncContext(routing);
  const rt = statementsOn(ctx, 'postgres');
  const read = () => rt.query(rt.statement('SELECT id FROM users'), []);
  const write = () => rt.exec(rt.statement('INSERT INTO users (name) VALUES (?)', { write: true }), ['A']);

  await withMiddlewareScope(async () => {
    use(createMiddleware({ execute: function (next, sql, params) { seen.push(sql); return next(sql, params); } }));
    // Before any transaction: a plain read ⇒ the READER (the sticky clock is unarmed).
    await read();
    await withTransactionAsync(ctx, async () => {
      // A READ inside the tx: its intent says READER, but the tx PIN wins — and it acquires NO further
      // connection, because the pinned one is not drawn from a pool per statement.
      await read();
      await write();
    });
    // The COMMIT armed writer-sticky: the SAME plain read now routes to the WRITER (read-your-writes).
    clock += 100;
    await read();
  });

  expect(pools).toEqual(['reader', 'writer', 'writer']);
  expect(seen).toEqual([
    'SELECT id FROM users',
    'BEGIN',
    'SELECT id FROM users',
    'INSERT INTO users (name) VALUES ($1)',
    'COMMIT',
    'SELECT id FROM users',
  ]);
});

// ── #217 named-DB: the statement's own connection reaches the router, or is LOUD ─────────────────

test('#217 — a statement carries its `db` onto the StatementIntent, so the ROUTER sees the named database', async () => {
  // The wire half of the lowering, on the async (routed) plane: two registered connections, each its own
  // pool, and the statement's `db` is the ONLY thing that decides which one serves the statement. A
  // recording pool per connection makes the choice observable — the offline twin of the live cross-DB
  // gate (`test/integration/NamedDbCodegen.test.ts`).
  const served: string[] = [];
  const poolFor = (label: string): AsyncConnectionPool => ({
    async acquire(): Promise<AsyncConnection> {
      served.push(label);
      return {
        execute: () => Promise.resolve([{ who: label }] as Rows),
        run: () => Promise.resolve({ changes: 1, lastInsertRowid: 0 } as RunInfo),
      };
    },
    release: () => Promise.resolve(),
  });
  const a = poolFor('A');
  const b = poolFor('B');
  const registry = new ConnectionRegistry(new Map([
    ['default', { reader: a, writer: a }],
    ['B', { reader: b, writer: b }],
  ]));
  const execAsync = new PooledAsyncContext({ registry, sticky: new WriterStickyClock({ useWriterAfterTransaction: false }) });
  const rt = statementsOn(execAsync, 'postgres');
  const call = (db: string | null) => rt.query(rt.statement('SELECT 1', { db }), []);

  // NAMED ⇒ B's pool served it, and the row proves it came from there (not merely that B was acquired).
  expect(await call('B')).toEqual([{ who: 'B' }]);
  // NULL (the default connection — and the pre-#217 lowering) ⇒ the DEFAULT pool. This is the negative
  // control in place: with the name dropped, the SAME statement lands on a DIFFERENT database.
  expect(await call(null)).toEqual([{ who: 'A' }]);
  expect(served).toEqual(['B', 'A']);
  // An UNREGISTERED name is LOUD, never a silent fall back to the default.
  await expect((async () => call('ghost'))()).rejects.toThrow(/no connection registered under name 'ghost'/);
});

test('#217 — a NON-ROUTED (single-connection) context REJECTS a named statement instead of running it', () => {
  // The seam's own fail-closed half: `contextForConnection` holds ONE connection and no registry, so a
  // statement naming another database cannot be honored. Running it on that one connection anyway is the
  // silent wrong-database execution the named-DB lowering exists to prevent — every single-DB deployment
  // is precisely where it would go unnoticed.
  const calls: Call[] = [];
  const ctx = syncStatementsOn(contextForConnection(recordingConn(calls)), 'sqlite');
  expect(() => send({ sql: 'SELECT id, name FROM users', params: [], db: 'analytics' }, ctx)).toThrow(
    /a statement names connection 'analytics'.*no connection registry/s,
  );
  expect(calls).toEqual([]); // it never reached the database
  // The DEFAULT connection is the single-connection case itself and still runs.
  expect(send({ sql: 'SELECT id, name FROM users', params: [], db: null }, ctx).length).toBe(2);
});

// ── #217 R1/R2 — inside a transaction the named db must AGREE, or be LOUD ─────────────────────────

test('#217 — a statement naming a DIFFERENT db than the tx opened on is LOUD; the tx\'s own db still runs', async () => {
  // The pin is resolved BEFORE routing (per-execution ownership depends on it), so `intent.db` used to be
  // dropped unread: a `db:"B"` statement inside a tx opened on the DEFAULT connection ran on the DEFAULT
  // one, silently, and an UNREGISTERED name never surfaced at all. A transaction is ONE connection on ONE
  // database, so the two cannot both be honored — the only honest outcomes are "runs on its own db" and
  // "loud". The whole matrix is asserted here, INCLUDING the normal cases that must NOT become loud.
  const served: string[] = [];
  const poolFor = (label: string): AsyncConnectionPool => ({
    async acquire(): Promise<AsyncConnection> {
      served.push(label);
      return {
        execute: () => Promise.resolve([{ who: label }] as Rows),
        run: () => Promise.resolve({ changes: 1, lastInsertRowid: 0 } as RunInfo),
      };
    },
    release: () => Promise.resolve(),
  });
  const a = poolFor('A');
  const b = poolFor('B');
  const execAsync = new PooledAsyncContext({
    registry: new ConnectionRegistry(new Map([['default', { reader: a, writer: a }], ['B', { reader: b, writer: b }]])),
    sticky: new WriterStickyClock({ useWriterAfterTransaction: false }),
  });
  const rt = statementsOn(execAsync, 'postgres');
  const call = (db: string | null) => rt.query(rt.statement('SELECT 1', { db }), []);

  // A transaction on the DEFAULT connection.
  await withTransactionAsync(execAsync, async () => {
    // The ORDINARY in-body statement (no name) resolves the pin — unchanged, and it must NOT be loud.
    expect(await call(null)).toEqual([{ who: 'A' }]);
    // A statement naming ANOTHER database is LOUD. Before this it returned `[{who:'A'}]` — the tx's DB.
    await expect(call('B')).rejects.toThrow(/names connection 'B'.*transaction opened on 'default'/s);
    // An UNREGISTERED name is loud too (the pin used to swallow it whole).
    await expect(call('ghost')).rejects.toThrow(/names connection 'ghost'.*transaction opened on 'default'/s);
  });

  // A transaction on 'B': the statement naming 'B' AGREES and runs on the pin; 'default' now disagrees.
  served.length = 0;
  await withTransactionAsync(execAsync, async () => {
    expect(await call('B')).toEqual([{ who: 'B' }]);
    expect(await call(null)).toEqual([{ who: 'B' }]);
    await expect(call('default')).rejects.toThrow(/names connection 'default'.*transaction opened on 'B'/s);
  }, {}, 'postgres', undefined, 'B');
  // ONE acquire for the whole tx — the agreement check did not turn an in-body statement into a second
  // pooled checkout (that would break per-execution ownership while looking green).
  expect(served).toEqual(['B']);
});

test('#217 R2 — a NON-ROUTED context rejects a named statement identically inside a tx and outside it', () => {
  // The parity half: this guard used to sit BEFORE the pin on the TS/php planes and AFTER it on
  // go/py/rust, so "a named statement in a non-routed tx" threw in two languages and ran silently in
  // three. Both states are now the same LOUD outcome, and the ordinary unnamed statement still runs.
  const calls: Call[] = [];
  const base = contextForConnection(recordingConn(calls));
  const txCtx = base.withConnection(recordingConn(calls), true);
  for (const ctx of [base, txCtx]) {
    const rt = syncStatementsOn(ctx, 'sqlite');
    expect(() => send({ sql: 'SELECT id, name FROM users', params: [], db: 'analytics' }, rt)).toThrow(
      /names connection 'analytics'/,
    );
    expect(send({ sql: 'SELECT id, name FROM users', params: [], db: null }, rt).length).toBe(2);
  }
});

test('#217 — the writer/read-only SCOPE inside a named tx keeps the agreement (TS carries the name on the ALS pin)', async () => {
  // The 5-language twin of the php/go/rust/python "derivation keeps the name" gates. php dropped the tx's
  // connection name when DERIVING a read-only ctx (its `withReadOnly()`), which kept the PIN — so the tx's
  // OWN database got a FALSE LOUD and the other one RAN on the pinned connection. TS cannot lose it the
  // same way, because the name rides on the ALS pin rather than on the ctx object and `withWriter` /
  // `withReadOnly` are ALS scopes that do not re-derive it — this pins exactly that, so a future change to
  // where the name lives cannot silently reintroduce php's defect here.
  const served: string[] = [];
  const poolFor = (label: string): AsyncConnectionPool => ({
    async acquire(): Promise<AsyncConnection> {
      served.push(label);
      return {
        execute: () => Promise.resolve([{ who: label }] as Rows),
        run: () => Promise.resolve({ changes: 1, lastInsertRowid: 0 } as RunInfo),
      };
    },
    release: () => Promise.resolve(),
  });
  const a = poolFor('A');
  const b = poolFor('B');
  const execAsync = new PooledAsyncContext({
    registry: new ConnectionRegistry(new Map([['default', { reader: a, writer: a }], ['B', { reader: b, writer: b }]])),
    sticky: new WriterStickyClock({ useWriterAfterTransaction: false }),
  });
  const rt = statementsOn(execAsync, 'postgres');
  const call = (db: string | null) => rt.query(rt.statement('SELECT 1', { db }), []);

  await withTransactionAsync(execAsync, async () => {
    // Inside a withWriter scope (which also enters the read-only scope — the two derivations php split):
    // the tx's OWN database still runs on the pin, an unnamed statement does too, and the OTHER database
    // stays LOUD. `withWriter` cannot even divert the pool here — the pin is resolved first.
    await withWriter(async () => {
      expect(await call('B')).toEqual([{ who: 'B' }]);
      expect(await call(null)).toEqual([{ who: 'B' }]);
      await expect(call('default')).rejects.toThrow(/names connection 'default'.*transaction opened on 'B'/s);
    });
  }, {}, 'postgres', undefined, 'B');
  expect(served).toEqual(['B']); // ONE acquire for the whole tx — the scope did not check out a second
});

test('a statement runs on the context withAmbientContext bound: the innermost one, and each concurrent call on its own', async () => {
  const read = statement('SELECT id FROM users', { dialect: 'sqlite' });
  const [first, second]: [Call[], Call[]] = [[], []];
  const [on, other] = [first, second].map((calls) => contextForConnection(recordingConn(calls)));
  withAmbientContext(on, () => {
    querySync(read, []);
    withAmbientContext(other, () => querySync(read, []));
    querySync(read, []);
  });
  expect([first.length, second.length]).toEqual([2, 1]);

  const later = (ctx: typeof on, ms: number) => withAmbientContext(ctx, async () => { await new Promise((r) => setTimeout(r, ms)); querySync(read, []); });
  await Promise.all([later(on, 2), later(other, 1), later(other, 3)]);
  expect([first.length, second.length]).toEqual([3, 3]);
});

test('a statement outside withAmbientContext fails: it has no connection to run on', async () => {
  const outside = /no bound execution context — call the generated function inside withAmbientContext\(ctx, fn\)/;
  const read = statement('SELECT 1', { dialect: 'postgres' });
  expect(() => querySync(read, [])).toThrow(outside);
  expect(() => execSync(statement('DELETE FROM users', { dialect: 'sqlite', write: true }), [])).toThrow(outside);
  await expect(query(read, [])).rejects.toThrow(outside);
  await expect(exec(read, [])).rejects.toThrow(outside);
});
