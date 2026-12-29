/**
 * Unit coverage for the op-independent runtime leaves (`src/scp/leaves.ts`): the statement leaves (`query` /
 * `writeSQL` / `writeReturning` / `runSQL`) and the value leaves.
 *
 * Exercises the REAL plain leaf functions directly against a fake {@link SyncConnection} (the
 * central seam's driver contact) — no native driver, so it runs in any env (better-sqlite3 is
 * arch-gated here). It pins the load-bearing transport behavior:
 *   - a relation reads N+1-free (parents → distinct → children WHERE fk = ANY($1) → attach) = 2 queries;
 *   - the key array binds as ONE param: MySQL/SQLite JSON-encoded, PostgreSQL a raw array;
 *   - the deferred PG cast resolves from the real keys (`::int[]`, v1 byte-parity) + `?`→`$N` render;
 *   - a write routes through the `run` seam and returns the number of rows it wrote.
 */

import Database from 'better-sqlite3';
import { test, expect, aroundEach, describe, it } from 'vitest';
import { attach, attachOne, first, one, present, concat, batches, now, dateText, likeText, hexText, pageCount, jsonText, leafHandlers, leafHandlersAsync, type LeafContext } from '../../src/scp/leaves';
import { LimitExceededError } from '../../src/scp/errors';
import type { Value } from 'behavior-contracts/runtime';
import {
  contextForConnection,
  contextForDriver,
  PooledAsyncContext,
  transaction,
  withTransactionAsync,
  type SyncConnection,
  type AsyncConnection,
  type AsyncConnectionPool,
  type Rows,
  type RunInfo,
} from '../../src/scp/exec-context';
import { ConnectionRegistry, withWriter } from '../../src/scp/connection-routing';
import { defaultRegistry } from '../helpers/registry';
import { withReadOnly, WriteInReadOnlyContextError, WriteOutsideTransactionError } from '../../src/scp/tx-options';
import { createMiddleware, Middleware } from '../../src/Middleware';
import { DBModel } from '../../src/DBModel';
import { distinctKeys } from '../../src/scp/grouping';
import { AS_GIVEN, keysOf, nested } from '../helpers/leaf-rows';

// Each test is one request: the Middleware.run scope around it holds the request's connections.
aroundEach(async (runTest) => {
  await Middleware.run(() => runTest());
});

interface Call { kind: 'execute' | 'executeSafe' | 'run'; sql: string; params: unknown[] }

/** The control record a statement declares; the facts it does not set are `null`. */
const opts = (o: Record<string, unknown>): Value => ({ db: null, parts: null, guard: null, cast: null, ...o }) as Value;

/** A WHERE part as the SELECT builder lowers it: the remaining items joined with ` AND `, the first after `lead`. */
const where = (items: unknown[], t: { lead: string; tail: string; tailParams: unknown[] }) => ({ lead: ` ${t.lead} `, join: ' AND ', items, tail: t.tail, tailParams: t.tailParams, needed: false });

/** The statement leaves as a relation read calls them: with no per-kind middleware constants. */
function reads(h: ReturnType<typeof leafHandlers>) {
  return {
    ...h,
    query: (sql: string, params: unknown[], o: Value) => h.query(sql, params, '', '', 0n, 0n, o, ...AS_GIVEN),
    writeSQL: (sql: string, params: unknown[], o: Value) => h.writeSQL(sql, params, '', '', 0n, 0n, o),
    writeReturning: (sql: string, params: unknown[], o: Value) => h.writeReturning(sql, params, null, '', '', 0n, 0n, o, ...AS_GIVEN),
  };
}

/** {@link reads} for the async leaves. */
function readsAsync(h: ReturnType<typeof leafHandlersAsync>) {
  return {
    ...h,
    query: (sql: string, params: unknown[], o: Value) => h.query(sql, params, '', '', 0n, 0n, o, ...AS_GIVEN),
    writeSQL: (sql: string, params: unknown[], o: Value) => h.writeSQL(sql, params, '', '', 0n, 0n, o),
    writeReturning: (sql: string, params: unknown[], o: Value) => h.writeReturning(sql, params, null, '', '', 0n, 0n, o, ...AS_GIVEN),
  };
}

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

// #region spec-REL-1
// @verifies REL-1-01, REL-1-1
test('[REL-1] relation read is N+1-free (2 queries) with JSON key param on sqlite + belongsTo grouping', () => {
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'sqlite' }));
  const posts = query('SELECT id, author_id FROM posts', [], null);
  const ids = keysOf(posts, 'author_id');
  const authors = query('SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))', [ids], null);
  const out = nested(posts, authors, 'author_id', 'id', 'author', true);
  // exactly two SELECTs — the child fetch is one batched `IN (json_each(?))`, never one-per-parent.
  // A read is always exact-integer (`executeSafeIntegers`), so an INTEGER column reads back in bc's `int`
  // model on every dialect; the count is of reads, not of which driver entry point served them.
  expect(calls.filter((c) => c.kind === 'executeSafe').length).toBe(2);
  // the deduped key set binds as ONE JSON string param
  expect(calls[1].params).toEqual(['[10,20]']);
  expect(out.length).toBe(3);
  expect(out[0].author).toMatchObject({ name: 'A' });
  expect(out[2].author).toMatchObject({ name: 'B' });
});
// #endregion

// @verifies REL-1
test('attachOne gives one parent its children, a list or one', () => {
  const user = { posts: [] as string[], team: null as string | null };
  expect(attachOne(user, ['a', 'b'], 'hasMany:posts')).toBe(user);
  expect(attachOne(user, 'c', 'belongsTo:team')).toEqual({ posts: ['a', 'b'], team: 'c' });
});

test('attach gives each parent the children of its key', () => {
  const parents = (field: string) => [1n, 2n, null, 1n].map((id) => ({ id, [field]: undefined }) as Record<string, unknown>);
  const many = attach(parents('posts'), [1n, 2n, null, 1n], ['a', 'b', 'c'], [1n, 1n, null], 'hasMany:posts', false);
  expect(many.map((p) => p.posts)).toEqual([['a', 'b'], [], [], ['a', 'b']]);
  const one = attach(parents('author'), [1n, 2n, null, 1n], ['a', 'b', 'c'], [1n, 1n, null], 'belongsTo:author', true);
  expect(one.map((p) => p.author)).toEqual(['a', null, null, 'a']);
});

// @verifies REL-1, REL-1-1, SQL-2
test('a composite key is a pair, whose `b` may be another', () => {
  const keys = [{ a: 1n, b: 'x' }, { a: 1n, b: 'x' }, { a: 1n, b: 'y' }, null, { a: 2n, b: 'x' }];
  expect(distinctKeys(keys)).toEqual([keys[0], keys[2], keys[4]]);
  const three = (c: bigint) => ({ a: 1n, b: { a: 'x', b: c } });
  expect(distinctKeys([three(3n), three(3n), three(4n)])).toHaveLength(2);
  const { tuples } = leafHandlers({ exec: null as never, dialect: 'postgres' });
  expect(tuples([{ a: 1n, b: 'x' }, { a: 9007199254740993n, b: 'y' }])).toBe('[[1,"x"],[9007199254740993,"y"]]');
  expect(tuples([three(3n)])).toBe('[[1,"x",3]]');
  expect(tuples([])).toBe('[]');
});

// @verifies GEN-16
test('present gives the value, and fails for null with the column', () => {
  expect(present(0n, 'User.id')).toBe(0n);
  expect(() => present(null, 'User.id')).toThrow(/^User\.id: expected a value, got null/);
});

// @verifies COL-8, COL-8-1
test('an integer is a Float too, and a whole number an Int; any other value of another type than declared fails', () => {
  const read = (...rows: Rows) => {
    const conn = { ...recordingConn([]), executeSafeIntegers: () => rows };
    const fields = { model: 'Item', columns: [['n', 'int'], ['a', { nullable: 'float', optional: false }], ['b', { nullable: 'bool', optional: false }]] as const };
    return leafHandlers({ exec: contextForConnection(conn), dialect: 'sqlite' }).query('SELECT', [], '', '', 0n, 0n, null, fields, AS_GIVEN[1]);
  };
  expect(read({ n: 1n, a: 9007199254740993n, b: true }, { n: 2, a: 1.5, b: null })).toEqual([{ n: 1n, a: 9007199254740992, b: true }, { n: 2n, a: 1.5, b: null }]);
  for (const [name, type, v, kind, raw] of [['n', 'int', 'x', 'string', 'x'], ['n', 'int', 1.5, 'number', '1.5'], ['a', 'float', '3', 'string', '3'], ['b', 'bool', 2n, 'number', '"2"']] as const) {
    expect(() => read({ n: 1n, a: 1, b: null }, { n: 1n, a: 1, b: null, [name]: v })).toThrow(expect.objectContaining({
      code: 'TYPE_MISMATCH', message: `Item: ${name}: expected ${type}, got ${kind}`,
      detail: { kind: 'typeMismatch', model: 'Item', field: name, expectedType: type, actualWireType: kind, rawValue: raw },
    }));
  }
});

// A hook that returns the rows it holds, the same rows each time: two reads with a relation both get the right graph,
// and the held rows do not change.
// @verifies REL-1
test('the rows an execute hook holds stay as they are', () => {
  const held = new Map<string, { rows: Record<string, unknown>[]; rowCount: number | null }>();
  const off = DBModel.use(createMiddleware({
    execute: (next, sql, params) => {
      const hit = held.get(sql);
      if (hit !== undefined) return hit as never; // the sync leaves take the result as it is
      const out = next(sql, params) as unknown as { rows: Record<string, unknown>[]; rowCount: number | null };
      held.set(sql, out);
      return out as never;
    },
  }));
  try {
    const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn([])), dialect: 'sqlite' }));
    const read = () => nested(query('SELECT id, name FROM users', [], null), query('SELECT id, author_id FROM posts', [], null), 'id', 'author_id', 'posts');
    const want = [
      { id: 10, name: 'A', posts: [{ id: 1, author_id: 10 }, { id: 2, author_id: 10 }] },
      { id: 20, name: 'B', posts: [{ id: 3, author_id: 20 }] },
    ];
    expect(read()).toEqual(want);
    expect(read()).toEqual(want);
    expect([...held.values()].map((r) => r.rows)).toEqual([
      [{ id: 10, name: 'A' }, { id: 20, name: 'B' }],
      [{ id: 1, author_id: 10 }, { id: 2, author_id: 10 }, { id: 3, author_id: 20 }],
    ]);
  } finally {
    off();
  }
});

// @verifies REL-1-1, SQL-1
test('postgres: key array binds raw, placeholders render $N', () => {
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'postgres' }));
  const posts = query('SELECT id, author_id FROM posts', [], null);
  const ids = keysOf(posts, 'author_id');
  query('SELECT id, name FROM users WHERE id = ANY(?::int[])', [ids], null);
  expect(calls[1].sql).toContain('ANY($1::int[])');
  expect(Array.isArray(calls[1].params[0])).toBe(true);
});

// @verifies CR-016-01
test('a write routes through the run seam and returns the number of rows it wrote', () => {
  const calls: Call[] = [];
  const { writeSQL } = reads(leafHandlers({ exec: contextForConnection({ ...recordingConn(calls), inTransaction: () => true }), dialect: 'sqlite' }));
  const out = writeSQL('INSERT INTO users(id,name) VALUES (?,?)', [30, 'C'], null);
  expect(calls[0].kind).toBe('run');
  expect(out).toBe(1n); // bc `int`
});

// ── #151 the DYNAMIC (SKIP) WHERE — assembled by the transport at EXECUTION time ────────────────
//
// The fragment vocabulary is SQL text + params + a SKIP FLAG: every fragment is the SAME homogeneous
// struct `{ skipped, sql, params }`, and a skipped one is PRESENT with `skipped: true` (bc carries the
// per-call SKIP decision as DATA, never a `cond`-to-null variant element). The leaf drops the skipped
// fragments, joins the survivors, splices the clause at the WHERE position, and only THEN renders
// `?`→`$N` on the final SQL: the statement's shape is not known until the call, so it cannot be
// rendered at generate time. `parts` is OPTIONAL — a bounded statement OMITS it.

// @verifies GEN-15
test('a SKIP plan assembles only the surviving fragments, at the WHERE position, before the tail', () => {
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'sqlite' }));
  // With a plan the `sql` port is the statement's HEAD (it ends at the WHERE region) and the plan carries
  // what finishes it: `lead` (no static WHERE here ⇒ the clause OPENS one), the `tail` text and the
  // tail's own bound values. Nothing scans the statement to find the boundary (#198 / #202).
  const head = { sql: 'SELECT id, author_id FROM posts', params: [] };
  const tail = { lead: 'WHERE', tail: ' ORDER BY id ASC LIMIT 20', tailParams: [] };

  // The middle fragment is SKIPPED (`skipped: true`) — present with plausible sql/params, but dropped
  // by the leaf, so the surviving assembly is exactly `author_id = ? AND id >= ?`.
  query(head.sql, head.params, opts({ parts: [where([{ skipped: false, sql: 'author_id = ?', params: [10] }, { skipped: true, sql: 'status = ?', params: ['draft'] }, { skipped: false, sql: 'id >= ?', params: [2] }], tail)] }));
  expect(calls[0].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = ? AND id >= ? ORDER BY id ASC LIMIT 20');
  expect(calls[0].params).toEqual([10, 2]);

  // Every fragment skipped ⇒ no WHERE at all (head + tail is the statement exactly as compiled).
  query(head.sql, head.params, opts({ parts: [where([{ skipped: true, sql: 'status = ?', params: ['draft'] }, { skipped: true, sql: 'author_id = ?', params: [99] }], tail)] }));
  expect(calls[1].sql).toBe('SELECT id, author_id FROM posts ORDER BY id ASC LIMIT 20');
  expect(calls[1].params).toEqual([]);

  // No plan at all ⇒ the `sql` port is the WHOLE statement and passes through unchanged.
  query('SELECT id, author_id FROM posts ORDER BY id ASC LIMIT 20', [], null);
  expect(calls[2].sql).toBe('SELECT id, author_id FROM posts ORDER BY id ASC LIMIT 20');
});

// @verifies GEN-15
test('#198 / #202 — the tail is TEXT the leaf appends: a nested tail and a quoted `?` cannot move the splice', () => {
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'postgres' }));
  // A CTE that is a statement of its OWN — it carries a tail (` ORDER BY … LIMIT …`), a real WHERE and a
  // QUOTED ` WHERE ` — is entirely inside the HEAD, and the head's own WHERE region is where it ends. The
  // tail carries a QUOTED `?` beside the bound page. A lexical scan of the finished statement spliced
  // inside the CTE, read the quoted ` WHERE ` as a real one, and counted the quoted `?` as a bound slot.
  const head = {
    sql: "WITH d AS (SELECT id, author_id FROM posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 5) SELECT id, author_id FROM d",
    params: [],
  };
  query(
    head.sql,
    head.params,
    opts({
      parts: [where([{ skipped: false, sql: 'author_id = ?', params: [10] }], { lead: 'WHERE', tail: " ORDER BY CASE WHEN status = '?' THEN 0 ELSE 1 END, id ASC LIMIT ?", tailParams: [3] })],
    }),
  );
  // The clause lands after the OUTER `FROM d` (the head's end) and OPENS a WHERE — the CTE's WHERE is
  // not the outer statement's. `?`→`$N` numbers only the REAL placeholders, so the quoted one stays text.
  expect(calls[0].sql).toBe(
    "WITH d AS (SELECT id, author_id FROM posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 5) SELECT id, author_id FROM d WHERE author_id = $1 ORDER BY CASE WHEN status = '?' THEN 0 ELSE 1 END, id ASC LIMIT $2",
  );
  // The survivor binds BEFORE the tail's own value, and the quoted `?` binds nothing.
  expect(calls[0].params).toEqual([10, 3]);
});

// @verifies GEN-15
test('#192 — the survivors CONTINUE the statement\'s BOUNDED WHERE, binding between it and the page tail', () => {
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'sqlite' }));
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

  query(head.sql, head.params, opts({ parts: [where([{ skipped: false, sql: 'status = ?', params: ['live'] }, { skipped: false, sql: 'id >= ?', params: [2] }], tail)] }));
  // ONE WHERE — the survivors continue the bounded one with ` AND `, at the position it ends…
  expect(calls[0].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = ? AND status = ? AND id >= ? ORDER BY id ASC LIMIT ?');
  // …and their params bind at the slot their own `?`s occupy: after the bounded value, before the count.
  expect(calls[0].params).toEqual([10, 'live', 2, 20]);

  // A skipped fragment is dropped from BOTH the text and the binding.
  query(head.sql, head.params, opts({ parts: [where([{ skipped: true, sql: 'status = ?', params: [null] }, { skipped: false, sql: 'id >= ?', params: [2] }], tail)] }));
  expect(calls[1].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = ? AND id >= ? ORDER BY id ASC LIMIT ?');
  expect(calls[1].params).toEqual([10, 2, 20]);

  // EVERY fragment skipped ⇒ the emitted statement runs exactly as it was compiled (bounded WHERE and all).
  query(head.sql, head.params, opts({ parts: [where([{ skipped: true, sql: 'status = ?', params: [null] }, { skipped: true, sql: 'id >= ?', params: [null] }], tail)] }));
  expect(calls[2].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = ? ORDER BY id ASC LIMIT ?');
  expect(calls[2].params).toEqual([10, 20]);
});

// @verifies SQL-1
test('`?`→`$N` is rendered AFTER the SKIP assembly, so the numbering follows the FINAL statement', () => {
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'postgres' }));
  const head = { sql: 'SELECT id, author_id FROM posts', params: [] };
  const tail = { lead: 'WHERE', tail: ' ORDER BY id ASC', tailParams: [] };

  query(head.sql, head.params, opts({ parts: [where([{ skipped: false, sql: 'author_id = ?', params: [10] }, { skipped: false, sql: 'id >= ?', params: [2] }], tail)] }));
  expect(calls[0].sql).toBe('SELECT id, author_id FROM posts WHERE author_id = $1 AND id >= $2 ORDER BY id ASC');

  // The SAME plan with the first fragment skipped renumbers — proof the render cannot happen earlier.
  query(head.sql, head.params, opts({ parts: [where([{ skipped: true, sql: 'author_id = ?', params: [10] }, { skipped: false, sql: 'id >= ?', params: [2] }], tail)] }));
  expect(calls[1].sql).toBe('SELECT id, author_id FROM posts WHERE id >= $1 ORDER BY id ASC');
  expect(calls[1].params).toEqual([2]);
});

// @verifies LIMIT-1, GEN-10
test('the relation guard trips on the RAW child rows, and an uncapped statement is never checked', () => {
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'sqlite' }));
  const base = { sql: 'SELECT id, author_id FROM posts', params: [] };

  // 3 child rows > cap 2 ⇒ the transport throws with the relation-context fields and the EXACT batch
  // total (the batch is fetched in full — v1 `_selectForRelation` parity, no `LIMIT cap + 1` here).
  // The cap rides as the OPTIONAL single `guard` port — the resolved relation cap.
  expect(() => query(base.sql, base.params, opts({ guard: { limit: 2, model: 'posts', relation: 'posts' } }))).toThrow(LimitExceededError);
  try {
    query(base.sql, base.params, opts({ guard: { limit: 2, model: 'posts', relation: 'posts' } }));
  } catch (e) {
    const err = e as LimitExceededError;
    expect([err.limit, err.actualCount, err.context, err.modelName, err.relationName]).toEqual([2, 3, 'relation', 'posts', 'posts']);
  }

  // Within the cap, and with no guard at all, the rows come back untouched.
  expect(query(base.sql, base.params, opts({ guard: { limit: 3, model: 'posts', relation: 'posts' } }))).toHaveLength(3);
  expect(query(base.sql, base.params, null)).toHaveLength(3);
});

// @verifies GEN-10, LIMIT-1
test('the leaf handler reads the cap as a number (bc int is a BigInt), and an absent control record as a plain read', () => {
  const calls: Call[] = [];
  const handler = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'sqlite' })).query;
  // The generated module hands the control facts as the ONE `opts` record (#193), never as loose arguments.
  // The cap arrives in bc's `int` value model — a BigInt on the TS plane — and must still compare and
  // REPORT as the `number` the error contract declares.
  try {
    handler('SELECT id, author_id FROM posts', [], opts({ guard: { limit: 2n, model: 'posts', relation: 'posts' } }));
    throw new Error('the guard must trip');
  } catch (e) {
    const err = e as LimitExceededError;
    expect(err).toBeInstanceOf(LimitExceededError);
    expect(typeof err.limit).toBe('number');
    expect(err.limit).toBe(2);
  }

  // An ABSENT record is the plain READ a bounded statement declares by omission — not an error.
  expect(handler('SELECT id, author_id FROM posts', [], null)).toEqual(expect.any(Array));
});

// #207 — the leaf hands the seam ONE StatementIntent, derived from the statement's RUN MODE, and the
// routing layer resolves the CONNECTION from it (`resolvePool`: write ⇒ writer). The branch that picks
// the SEAM is a different question: a RETURNING write runs on the ROW seam (`execute`) yet is still a
// write. Deriving the intent from the branch instead sent `INSERT … RETURNING` to the READ REPLICA.
// The single-pool conformance setup cannot see this (every intent returns the same pool), so the gate
// SPLITS reader and writer and records which pool served each statement — the TS leg of the five.
// @verifies RW-1, SQL-3-02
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
    registry: defaultRegistry({ reader: recording('reader'), writer: recording('writer') }),
  };
  const execAsync = new PooledAsyncContext(routing);
  const leaves = readsAsync(leafHandlersAsync({ execAsync, dialect: 'postgres' }));
  const handler = leaves.query;
  const call = (write: { returning: boolean }) =>
    transaction(execAsync, async () =>
      write.returning ? leaves.writeReturning('INSERT INTO users (name) VALUES (?) RETURNING id', ['A'], null) : leaves.writeSQL('INSERT INTO users (name) VALUES (?)', ['A'], null));

  // A plain READ (the bounded statement whose `opts` is null) → the READER.
  await handler('SELECT id FROM users', [], null);
  expect(log).toEqual(['reader']);

  // A RETURNING write → the WRITER, even though it runs on the ROW seam. This is the #207 case: with
  // the intent taken from the branch it landed on the reader above.
  const returning = await call({ returning: true });
  expect(log).toEqual(['reader', 'writer']);
  // …and it really did take the ROW seam (the rows, not the number of rows written) —
  // so the two decisions are proven INDEPENDENT, not accidentally aligned.
  expect(returning).toEqual([{ id: 1 }]);

  // A NON-returning write → the WRITER too (the half that was already right stays right).
  const summary = await call({ returning: false });
  expect(log).toEqual(['reader', 'writer']); // the request took ONE writer connection, used by both writes
  expect(summary).toBe(1n);
});

// #215 — a covered-plane transaction is the runtime's ONE transaction: it acquires from the WRITER
// pool, PINS that connection for the whole body, issues its tx-control THROUGH the seam (so a
// registered middleware sees BEGIN/COMMIT), and the request reads from the writer after it. TS gets all four from
// `withTransactionAsync`, which is why it is the reference — go and rust each ran a private BEGIN/
// COMMIT beside the central one and lost some of them. The single-pool conformance/livedb setups
// cannot tell (reader IS writer there), so the gate SPLITS the pair — the TS leg of the five.
// @verifies GEN-3-01, MW-1-1, RW-1
test('#215 — a covered transaction opens on the WRITER, pins its body, whose statements go through the middlewares', async () => {
  const pools: string[] = [];
  const seen: string[] = [];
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
    registry: defaultRegistry({ reader: recording('reader'), writer: recording('writer') }),
  };
  const ctx = new PooledAsyncContext(routing);
  const leaves = readsAsync(leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' }));
  const read = () => leaves.query('SELECT id FROM users', [], null);
  const write = () => leaves.writeSQL('INSERT INTO users (name) VALUES (?)', ['A'], null);

  const off = DBModel.use(createMiddleware({ execute: async (next, sql, params) => { seen.push(sql); return next(sql, params); } }));
  try {
    // Before any transaction: a plain read ⇒ the READER.
    await read();
    await withTransactionAsync(ctx, async () => {
      // A READ inside the tx: its intent says READER, but the tx PIN wins — and it acquires NO further
      // connection, because the pinned one is not drawn from a pool per statement.
      await read();
      await write();
    });
    // The request used the writer: the SAME plain read now routes to the WRITER (read-your-writes).
    await read();
  } finally {
    off();
  }

  expect(pools).toEqual(['reader', 'writer']); // the request took ONE writer connection, used by the tx and the read after it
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

// @verifies GEN-6-1
test('#217 — the leaf carries `opts.db` onto the StatementIntent, so the ROUTER sees the named database', async () => {
  // The wire half of the lowering, on the async (routed) plane: two registered connections, each its own
  // pool, and the leaf's `db` field is the ONLY thing that decides which one serves the statement. A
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
  const execAsync = new PooledAsyncContext({ registry });
  const handler = readsAsync(leafHandlersAsync({ execAsync, dialect: 'postgres' })).query;
  const call = (db: string | null): Promise<unknown[]> => handler('SELECT 1', [], opts({ db }));

  // NAMED ⇒ B's pool served it, and the row proves it came from there (not merely that B was acquired).
  expect(await call('B')).toEqual([{ who: 'B' }]);
  // NULL (the default connection — and the pre-#217 lowering) ⇒ the DEFAULT pool. This is the negative
  // control in place: with the name dropped, the SAME statement lands on a DIFFERENT database.
  expect(await call(null)).toEqual([{ who: 'A' }]);
  expect(served).toEqual(['B', 'A']);
  // An UNREGISTERED name is LOUD, never a silent fall back to the default.
  await expect((async () => call('ghost'))()).rejects.toThrow(/no connection registered under name 'ghost'/);
});

// @verifies GEN-6-1
test('#217 — a NON-ROUTED (single-connection) context REJECTS a named statement instead of running it', () => {
  // The seam's own fail-closed half: `contextForConnection` holds ONE connection and no registry, so a
  // statement naming another database cannot be honored. Running it on that one connection anyway is the
  // silent wrong-database execution the named-DB lowering exists to prevent — every single-DB deployment
  // is precisely where it would go unnoticed.
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'sqlite' }));
  expect(() => query('SELECT id, name FROM users', [], opts({ db: 'analytics' }))).toThrow(
    /a statement names connection 'analytics'.*no connection registry/s,
  );
  expect(calls).toEqual([]); // it never reached the database
  // The DEFAULT connection is the single-connection case itself and still runs.
  expect(query('SELECT id, name FROM users', [], opts({ db: null })).length).toBe(2);
});

// ── #217 R1/R2 — inside a transaction the named db must AGREE, or be LOUD ─────────────────────────

// @verifies GEN-6-1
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
  });
  const handler = readsAsync(leafHandlersAsync({ execAsync, dialect: 'postgres' })).query;
  const call = (db: string | null): Promise<unknown[]> => handler('SELECT 1', [], opts({ db }));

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

// @verifies TX-10-2, GEN-6
test.each([
  [undefined, undefined, false], [undefined, 'default', false], [undefined, 'B', true],
  ['B', undefined, false], ['B', 'B', false], ['B', 'default', true],
])('a transaction in one on %s joins it, or is refused when it names another database: %s', async (outer, inner, refused) => {
  const served: string[] = [];
  const poolFor = (label: string): AsyncConnectionPool => ({
    acquire: () => {
      served.push(label);
      return Promise.resolve({
        execute: () => Promise.resolve([{ who: label }] as Rows),
        run: () => Promise.resolve({ changes: 1, lastInsertRowid: 0 } as RunInfo),
      });
    },
    release: () => Promise.resolve(),
  });
  const [a, b] = [poolFor('A'), poolFor('B')];
  const ctx = new PooledAsyncContext({
    registry: new ConnectionRegistry(new Map([['default', { reader: a, writer: a }], ['B', { reader: b, writer: b }]])),
  });
  let ran = false;
  const nested = withTransactionAsync(ctx, () => withTransactionAsync(ctx, async () => {
    ran = true;
  }, {}, 'postgres', undefined, inner), {}, 'postgres', undefined, outer);
  if (refused) await expect(nested).rejects.toThrow(/transaction opened on/);
  else await nested;
  expect([ran, served]).toEqual([!refused, [outer === 'B' ? 'B' : 'A']]);
});

// @verifies GEN-6-1
test('#217 R2 — a NON-ROUTED context rejects a named statement identically inside a tx and outside it', () => {
  // The parity half: this guard used to sit BEFORE the pin on the TS/php planes and AFTER it on
  // go/py/rust, so "a named statement in a non-routed tx" threw in two languages and ran silently in
  // three. Both states are now the same LOUD outcome, and the ordinary unnamed statement still runs.
  const calls: Call[] = [];
  const base = contextForConnection(recordingConn(calls));
  const txCtx = base.withConnection(recordingConn(calls), true);
  for (const ctx of [base, txCtx]) {
    const leaf: LeafContext = { exec: ctx, dialect: 'sqlite' };
    expect(() => reads(leafHandlers(leaf)).query('SELECT id, name FROM users', [], opts({ db: 'analytics' }))).toThrow(
      /names connection 'analytics'/,
    );
    expect(reads(leafHandlers(leaf)).query('SELECT id, name FROM users', [], opts({ db: null })).length).toBe(2);
  }
});

// @verifies GEN-6, RW-3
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
  });
  const handler = readsAsync(leafHandlersAsync({ execAsync, dialect: 'postgres' })).query;
  const call = (db: string | null): Promise<unknown[]> => handler('SELECT 1', [], opts({ db }));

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

// A write runs only inside an open transaction of the context it is bound to: outside one it fails before any SQL is
// issued, whatever it returns.
// @verifies CRUD-4-1
test('a read of generated code is sent once more, on a checked connection, after a connection error', async () => {
  const sent: string[] = [];
  const released: boolean[] = [];
  let connections = 0;
  let failures = 1;
  const pool: AsyncConnectionPool = {
    async acquire(): Promise<AsyncConnection> {
      const id = ++connections;
      return {
        async execute(sql) {
          sent.push(`#${id}: ${sql}`);
          if (sql !== 'SELECT 1' && failures-- > 0) throw Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
          return [{ id: 1n }] as Rows;
        },
        run: () => Promise.resolve({ changes: 0, lastInsertRowid: 0 } as RunInfo),
      };
    },
    async release(_conn, destroy): Promise<void> {
      released.push(destroy === true);
    },
  };
  const leaves = readsAsync(leafHandlersAsync({ execAsync: new PooledAsyncContext(pool), dialect: 'postgres' }));
  await Middleware.run(async () => {
    expect(await leaves.query('SELECT id FROM users', [], null)).toEqual([{ id: 1n }]);
    // A statement that calls a function is not sent again
    failures = 1;
    await expect(leaves.query('SELECT count(*) AS id FROM users', [], null)).rejects.toThrow('Connection terminated unexpectedly');
  });
  expect(sent).toEqual(['#1: SELECT id FROM users', '#2: SELECT 1', '#2: SELECT id FROM users', '#2: SELECT count(*) AS id FROM users']);
  expect(released).toEqual([true, true]);
});

// @verifies TX-9-01, GEN-3
describe('a write requires a transaction of its own context', () => {
  const ports = (returning: boolean) => ({
    sql: `INSERT INTO t (id) VALUES (1)${returning ? ' RETURNING id' : ''}`,
    params: [],
    opts: null,
  });

  for (const returning of [false, true]) {
    it(`sync, returning ${returning}: better-sqlite3's own transaction is one`, () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE t (id INTEGER)');
      const seen: string[] = [];
      const leaves = reads(leafHandlers({ exec: contextForDriver(db as never), dialect: 'sqlite' }));
      const write = returning ? leaves.writeReturning : leaves.writeSQL;
      const off = DBModel.use(createMiddleware({ execute: (next, sql, params) => (seen.push(sql), next(sql, params)) }));
      try {
        expect(() => write(ports(returning).sql, ports(returning).params, ports(returning).opts)).toThrow(WriteOutsideTransactionError);
        expect(() => withReadOnly(() => write(ports(returning).sql, ports(returning).params, ports(returning).opts))).toThrow(WriteInReadOnlyContextError);
        expect(seen).toEqual([]);
        db.exec('BEGIN');
        write(ports(returning).sql, ports(returning).params, ports(returning).opts);
        db.exec('ROLLBACK');
      } finally {
        off();
      }
      expect(seen).toHaveLength(1);
      expect(db.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 0 });
    });

    it(`async, returning ${returning}: a transaction of another context is not one`, async () => {
      const log: string[] = [];
      const conn: AsyncConnection = {
        execute: async (sql) => (log.push(sql), []),
        run: async (sql) => (log.push(sql), { changes: 1, lastInsertRowid: 0 }),
      };
      const context = () => new PooledAsyncContext({ acquire: async () => conn, release: async () => {} });
      const [ctx, other] = [context(), context()];
      const leaves = readsAsync(leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' }));
      const write = returning ? leaves.writeReturning : leaves.writeSQL;
      const run = async () => write(ports(returning).sql, ports(returning).params, ports(returning).opts);
      await expect(run()).rejects.toThrow(WriteOutsideTransactionError);
      await expect(transaction(other, run)).rejects.toThrow(WriteOutsideTransactionError);
      expect(log).toEqual(['BEGIN', 'ROLLBACK']); // the other context's
      await transaction(ctx, run);
      expect(log.slice(2)).toEqual(['BEGIN', ports(returning).sql, 'COMMIT']);
    });
  }
});

// ── the statement's parts, the find cap, runSQL, and the value leaves ──────────────────────────────

// @verifies GEN-15, LIMIT-1, TX-9-1
describe('the statement leaves', () => {
  const setPart = (items: unknown[], needed: boolean) => ({ lead: ' SET ', join: ', ', items, tail: '', tailParams: [], needed });

  it('joins each part after `sql` in text order, and binds the params in the order of that text', () => {
    const calls: Call[] = [];
    const { writeSQL } = reads(leafHandlers({ exec: contextForConnection({ ...recordingConn(calls), inTransaction: () => true }), dialect: 'postgres' }));
    const set = setPart([{ skipped: false, sql: 'name = ?', params: ['n'] }, { skipped: true, sql: 'email = ?', params: [null] }, { skipped: false, sql: 'age = ?', params: [3] }], true);
    const whereLive = { lead: ' AND ', join: ' AND ', items: [{ skipped: false, sql: 'status = ?', params: ['live'] }], tail: ' LIMIT ?', tailParams: [1], needed: false };
    writeSQL('UPDATE users', [], opts({ parts: [{ ...set, tail: ' WHERE id = ?', tailParams: [7] }, whereLive] }));
    expect(calls[0].sql).toBe('UPDATE users SET name = $1, age = $2 WHERE id = $3 AND status = $4 LIMIT $5');
    expect(calls[0].params).toEqual(['n', 3, 7, 'live', 1]);
  });

  it('runs nothing when a needed part has no item left: 0 rows written, no rows read', () => {
    const calls: Call[] = [];
    const leaves = reads(leafHandlers({ exec: contextForConnection({ ...recordingConn(calls), inTransaction: () => true }), dialect: 'sqlite' }));
    const none = opts({ parts: [setPart([{ skipped: true, sql: 'name = ?', params: [null] }], true)] });
    expect(leaves.writeSQL('UPDATE users', [], none)).toBe(0n);
    expect(leaves.writeReturning('UPDATE users', [], none)).toEqual([]);
    expect(leaves.query('SELECT id FROM users', [], none)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('fails a `find` over its cap (`relation` "") with the find error', () => {
    const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn([])), dialect: 'sqlite' }));
    try {
      query('SELECT id, author_id FROM posts', [], opts({ guard: { limit: 2n, model: 'posts', relation: '' } }));
      throw new Error('the cap must trip');
    } catch (e) {
      const err = e as LimitExceededError;
      expect(err).toBeInstanceOf(LimitExceededError);
      expect([err.limit, err.actualCount, err.context, err.modelName]).toEqual([2, 3, 'find', 'posts']);
    }
    expect(query('SELECT id, author_id FROM posts', [], opts({ guard: { limit: 3n, model: 'posts', relation: '' } }))).toHaveLength(3);
  });

  it('runSQL writes outside a transaction and returns the number of rows written', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1), (2)');
    const { runSQL } = leafHandlers({ exec: contextForDriver(db as never), dialect: 'sqlite' });
    expect(runSQL('UPDATE t SET id = id + ?', [10], null)).toBe(2n);
    expect(db.prepare('SELECT id FROM t ORDER BY id').all()).toEqual([{ id: 11 }, { id: 12 }]);
    expect(runSQL('SELECT id FROM t', [], null)).toBe(2n);
  });
});

// @verifies CRUD-8, GEN-4-1, COND-4
describe('the value leaves', () => {
  it('first / one / concat', () => {
    expect(first([])).toBeNull();
    expect(first([{ id: 1 }, { id: 2 }])).toEqual({ id: 1 });
    expect(one([{ id: 1 }])).toEqual({ id: 1 });
    expect(() => one([])).toThrow(TypeError);
    expect(concat([[{ id: 1 }], [], [{ id: 2 }]])).toEqual([{ id: 1 }, { id: 2 }]);
    const only = [{ id: 1 }];
    expect(concat([only])).toBe(only);
    expect(concat([])).toEqual([]);
  });

  it('batches cuts runs of `size`, then splits each in first-seen order', () => {
    const split = (size: bigint) => batches(['a', 'b', 'c', 'd'], [0n, 1n, 0n, 0n], size);
    expect(split(2n)).toEqual([{ a: 'a', b: ['a'] }, { a: 'b', b: ['b'] }, { a: 'c', b: ['c', 'd'] }]);
    expect(split(0n)).toEqual([{ a: 'a', b: ['a', 'c', 'd'] }, { a: 'b', b: ['b'] }]);
    // A negative number splits with its neighbours only.
    expect(batches(['a', 'b', 'c', 'd'], [-1n, -2n, -1n, -1n], 0n).map((run) => run.b)).toEqual([['a'], ['b'], ['c', 'd']]);
    expect(batches([], [], 2n)).toEqual([]);
  });

  it('now is UTC ISO 8601 with milliseconds; dateText has the three forms', () => {
    expect(now()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const t = '2026-01-02T23:04:05.678Z';
    const d = new Date(t);
    const p = (n: number, w = 2) => String(n).padStart(w, '0');
    const local = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    expect(dateText(t, 'utcDate')).toBe('2026-01-02');
    expect(dateText(t, 'localDate')).toBe(local);
    expect(dateText(t, 'localTime')).toBe(`${local} ${p(d.getHours())}:${p(d.getMinutes())}:05.678`);
    expect(() => dateText(t, 'week')).toThrow();
  });

  // @verifies COND-3
  it('pageCount gives a count back, and a negative one fails with its clause', () => {
    expect([pageCount('LIMIT', 0n), pageCount('OFFSET', 9007199254740993n)]).toEqual([0n, 9007199254740993n]);
    for (const clause of ['LIMIT', 'OFFSET'] as const) expect(() => pageCount(clause, -1n)).toThrow(`${clause} must be a non-negative integer (got number)`);
  });

  // @verifies GEN-12-5
  it('hexText gives the bytes of a base64 text in hex, and fails for another text', () => {
    expect([hexText(''), hexText('AP8B'), hexText('/w==')]).toEqual(['', '00ff01', 'ff']);
    for (const text of ['A', 'AP8', '/x==', 'AP 8B', '__8=']) expect(() => hexText(text), text).toThrow('expected base64 text');
  });

  it('likeText escapes % _ \\ and adds the wildcards asked for', () => {
    expect(likeText('50%_a\\b', true, false)).toBe('%50\\%\\_a\\\\b');
    expect(likeText('x', false, true)).toBe('x%');
    expect(likeText('x', false, false)).toBe('x');
  });

  it('jsonText leaves out the fields named, where they are null, at any depth', () => {
    const card = (): unknown => ({ title: 'a', phone: null, note: null, place: { city: 'x', zip: null }, on: true, size: 9007199254740993n });
    expect(jsonText(card(), 'phone,place,place.zip')).toBe('{"title":"a","note":null,"place":{"city":"x"},"on":true,"size":9007199254740993}');
    expect(jsonText([card(), { place: null }], 'place,place.zip,phone,note,on,size')).toBe('[{"title":"a","place":{"city":"x"},"on":true,"size":9007199254740993},{}]');
    expect(jsonText({ phone: null }, '')).toBe('{"phone":null}');
    expect(jsonText('a "b"', '')).toBe('"a \\"b\\""');
  });
});
