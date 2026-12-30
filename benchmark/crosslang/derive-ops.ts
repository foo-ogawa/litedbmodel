// ════════════════════════════════════════════════════════════════════════════
// Cross-lang ORM-bench OP-SQL DERIVATION — everything a cell would otherwise GUESS about a statement.
// ════════════════════════════════════════════════════════════════════════════
//
//   npx tsx benchmark/crosslang/derive-ops.ts <dialect>
//
// Runs immediately after `lm_orm_native sql` has merged the captured `ops` into
// `.setup/<dialect>.json` (benchmark/crosslang/run-cells.sh), and completes that artifact with the two
// facts the SDK baselines used to hand-write per language (#172):
//
//   recover       how MySQL, which has no RETURNING, gives the key of a row a write wrote: the insert id, or a
//                 read beside the write. The connection of the runtime runs that read BELOW the seam the
//                 capture listens on, so it is taken from where the runtime has it: the plan the
//                 generated code gives its `writeReturning` leaf (src/scp/makesql/mysql-returning.ts).
//
//   batchColumns  the columns a BATCH write's statement reads, IN ITS OWN ORDER. PostgreSQL's
//                 `UNNEST(?::int[], ?::text[]) AS v(id, name)` takes one array PER COLUMN, so the
//                 order is load-bearing; go was sorting its record keys alphabetically and rust was
//                 relying on a fixed tuple position, both of which agree with the statement only by
//                 coincidence. The column list is a property of the SQL, so it is read off the SQL.
//
// Both are written back into the ONE artifact every language already loads. No cell parses a
// statement to decide how to bind it, and no cell holds a statement of its own.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { _WrittenKeys } from '../../src/scp/leaf-transport.js';
import { ORM_DIALECTS, ORM_OPS, type OrmDialect } from './contract';

// @implements BENCH-1
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * How a cell gets the key of the row a MySQL write wrote: with an `idColumn` the insert id is the answer, and nothing is
 * read; else `selectSql` is run after the write, bound to the params of the write at `binds`. All of it is ONE logical
 * statement — which is what the runtime's seam counts — so a cell tallies the rows without bumping its statement count.
 */
// @implements BENCH-1
export interface OpRecovery {
  readonly writeSql: string;
  readonly selectSql: string;
  readonly binds: readonly number[];
  readonly idColumn: string;
}

/** What each operation of the generated code runs, in order: every method, on leaves that note their statement and answer one row. */
// @implements BENCH-1
export async function generatedStatements(dialect: OrmDialect): Promise<Record<string, { readonly sql: string; readonly recovery: OpRecovery | null }[]>> {
  const ran: Record<string, { sql: string; recovery: OpRecovery | null }[]> = {};
  let at: { sql: string; recovery: OpRecovery | null }[] = [];
  const note = (sql: string, recovery: OpRecovery | null = null): void => void at.push({ sql, recovery });
  const { bind } = (await import(`./ts-cell/bench_${dialect}/behaviors.ts`)) as { bind: (leaves: unknown) => Record<string, (input: unknown) => unknown> };
  const run = bind({
    query: (sql: string) => (note(sql), []),
    writable: () => 0n,
    writeSQL: (sql: string) => (note(sql), 1n),
    writeReturning: (sql: string, params: unknown[], keys: _WrittenKeys | null) => (note(sql, keys === null ? null : recoveryOf(sql, params, keys)), [{ id: 1n }]),
    distinct: () => [1n], // a key, for the statement of the relation to run
    tuples: () => '[]',
    firsts: () => [1n],
    seconds: () => [1n],
    attach: (parents: unknown) => parents,
    attachOne: (parent: unknown) => parent,
    first: (rows: unknown[]) => rows[0] ?? null,
    one: (rows: unknown[]) => rows[0],
    pageCount: (_clause: string, count: bigint) => count,
  });
  for (const op of ORM_OPS) {
    ran[op.id] = at = [];
    run[op.id](Object.fromEntries(Object.entries(op.input).map(([name, v]) => [name, typeof v === 'number' ? BigInt(v) : typeof v === 'object' && typeof v[0] === 'number' ? 1n : Array.isArray(v) ? v.map((r) => ('id' in r ? { ...r, id: BigInt(r.id) } : r)) : v])));
  }
  return ran;
}

/** The plan of a write as the cells execute it. */
// @implements BENCH-1
function recoveryOf(sql: string, params: readonly unknown[], keys: _WrittenKeys): OpRecovery {
  if (keys.before !== null || keys.anchorSql !== '' || keys.counted || keys.skipsDuplicate) throw new Error(`derive-ops: no cell runs the plan of '${sql.slice(0, 70)}…'`);
  const { after } = keys;
  const binds = (after?.params ?? []).map((p) => {
    const index = params.indexOf(p);
    if (index < 0) throw new Error(`derive-ops: the read beside '${sql.slice(0, 70)}…' binds a value the write does not`);
    return index;
  });
  return { writeSql: sql, selectSql: after === null ? '' : after.sql + after.tail, binds, idColumn: keys.idColumn };
}

/**
 * The columns a batch write's statement reads, in the order the statement names them — or null when
 * the statement is not a batch record write.
 *
 * Two spellings, because the three dialects have two: PostgreSQL names them in the `UNNEST` alias
 * list, MySQL's `JSON_TABLE` and SQLite's `json_each` read each one by its OBJECT path (`'$.email'`).
 * A relation KEY set rides the same constructs but addresses `'$'` or `'$[0]'` — an array element,
 * never a named field — which is exactly what tells the two apart without naming any op here.
 *
 * ORDER is contractual only where the statement binds ONE ARRAY PER COLUMN, which is PostgreSQL's
 * `UNNEST` and nothing else — there the Nth array must be the Nth alias, and getting it from the
 * statement is the whole point. MySQL and SQLite bind the record set as a single JSON payload read
 * BY NAME, so for them this is a set and the order it happens to come out in means nothing: SQLite's
 * `updateMany` mentions `'$.name'` before `'$.id'` because its SET subquery precedes its WHERE.
 */
// @implements BENCH-1
function batchColumns(sql: string): string[] | null {
  if (/^\s*SELECT\b/i.test(sql)) return null; // the keys of a relation are read off an UNNEST as well
  const unnest = /\bUNNEST\s*\(.*\)\s*AS\s+\w+\s*\(([^)]*)\)/i.exec(sql);
  if (unnest !== null) {
    const cols = unnest[1].split(',').map((c) => c.trim()).filter((c) => c.length > 0);
    if (cols.length > 0) return cols;
  }
  const cols: string[] = [];
  for (const [, col] of sql.matchAll(/'\$\.([A-Za-z_][A-Za-z0-9_]*)'/g)) if (!cols.includes(col)) cols.push(col);
  return cols.length > 0 ? cols : null;
}

/** Derive both maps for one dialect's captured `ops`. Exported so the unit gate can run it dry. */
// @implements BENCH-1
export async function derive(
  ops: Record<string, readonly string[]>,
  dialect: OrmDialect,
): Promise<{ recover: Record<string, (OpRecovery | null)[]>; batchColumns: Record<string, string[]> }> {
  const generated = await generatedStatements(dialect);
  const recover: Record<string, (OpRecovery | null)[]> = {};
  const batch: Record<string, string[]> = {};
  for (const [op, statements] of Object.entries(ops)) {
    const rs = statements.map((sql) => generated[op]?.find((s) => s.sql === sql)?.recovery ?? null);
    if (rs.some((r) => r !== null)) recover[op] = rs;
    for (const sql of statements) {
      const cols = batchColumns(sql);
      if (cols !== null) batch[op] = cols;
    }
  }
  return { recover, batchColumns: batch };
}

/** Complete one dialect's artifact in place, preserving every field already in it. */
// @implements BENCH-1
async function main(argv: readonly string[]): Promise<void> {
  const dialect = argv[0] as OrmDialect;
  if (!ORM_DIALECTS.includes(dialect)) {
    console.error(`usage: derive-ops.ts <${ORM_DIALECTS.join('|')}> (got ${argv[0] ?? 'nothing'})`);
    process.exit(1);
  }

  const path = join(HERE, '.setup', `${dialect}.json`);
  const doc = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const ops = doc.ops as Record<string, string[]> | undefined;
  if (ops === undefined || Object.keys(ops).length === 0) {
    console.error(
      `✗ ${path} carries no captured \`ops\`, so there is nothing to derive from.\n` +
        `  Run the capture first: (cd go && go run -tags bench_${dialect} ./lm_bench/lm_orm_native/ sql)`,
    );
    process.exit(1);
  }

  const { recover, batchColumns: batch } = await derive(ops, dialect);
  doc.recover = recover;
  doc.batchColumns = batch;
  writeFileSync(path, JSON.stringify(doc, null, 2) + '\n');
  const recovered = Object.values(recover).reduce((n, rs) => n + rs.filter((r) => r !== null).length, 0);
  console.error(
    `  ✓ ${path} — ${recovered} recovery statement(s), ${Object.keys(batch).length} batch column list(s) derived`,
  );
}

// Run only when INVOKED, so the unit gate can import `derive` and exercise it against the committed
// generated modules with no artifact and no database in the picture.
// @implements BENCH-1
if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void main(process.argv.slice(2));
}
