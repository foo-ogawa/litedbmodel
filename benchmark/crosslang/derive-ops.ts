// ════════════════════════════════════════════════════════════════════════════
// Cross-lang ORM-bench OP-SQL DERIVATION — everything a cell would otherwise GUESS about a statement.
// ════════════════════════════════════════════════════════════════════════════
//
//   npx tsx benchmark/crosslang/derive-ops.ts <dialect>
//
// Runs immediately after `lm_orm_native sql` has merged the captured `ops` into
// `.setup/<dialect>.json` with the columns used by batch writes.
//   batchColumns  the columns a BATCH write's statement reads, IN ITS OWN ORDER. PostgreSQL's
//                 `UNNEST(?::int[], ?::text[]) AS v(id, name)` takes one array PER COLUMN, so the
//                 order is load-bearing; go was sorting its record keys alphabetically and rust was
//                 relying on a fixed tuple position, both of which agree with the statement only by
//                 coincidence. The column list is a property of the SQL, so it is read off the SQL.
//
// The columns are written back into the ONE artifact every language already loads. No cell parses a
// statement to decide how to bind it, and no cell holds a statement of its own.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ORM_DIALECTS, ORM_OPS, type OrmDialect } from './contract';

// @implements BENCH-1
const HERE = dirname(fileURLToPath(import.meta.url));

/** What each operation of the generated code runs, in order: every method, on leaves that note their statement and answer one row. */
// @implements BENCH-1
export async function generatedStatements(dialect: OrmDialect): Promise<Record<string, string[]>> {
  const ran: Record<string, string[]> = {};
  let at: string[] = [];
  const note = (sql: string): void => void at.push(sql);
  const { bind } = (await import(`./ts-cell/bench_${dialect}/behaviors.ts`)) as { bind: (leaves: unknown) => Record<string, (input: unknown) => unknown> };
  const run = bind({
    query: (sql: string) => (note(sql), []),
    writable: () => 0n,
    writeSQL: (sql: string) => (note(sql), 1n),
    writeReturning: (sql: string) => (note(sql), [{ id: 1n }]),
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

/**
 * The columns a batch write's statement reads, in the order the statement names them — or null when
 * the statement is not a batch record write.
 *
 * Two spellings, because the two dialects have two: PostgreSQL names them in the `UNNEST` alias
 * list, SQLite's `json_each` reads each one by its OBJECT path (`'$.email'`).
 * A relation KEY set rides the same constructs but addresses `'$'` or `'$[0]'` — an array element,
 * never a named field — which is exactly what tells the two apart without naming any op here.
 *
 * ORDER is contractual only where the statement binds ONE ARRAY PER COLUMN, which is PostgreSQL's
 * `UNNEST` and nothing else — there the Nth array must be the Nth alias, and getting it from the
 * statement is the whole point. SQLite binds the record set as a single JSON payload read
 * BY NAME, so for it this is a set and the order it happens to come out in means nothing: SQLite's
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

/** Derive the batch columns from the captured statements. */
// @implements BENCH-1
export function derive(ops: Record<string, readonly string[]>): { batchColumns: Record<string, string[]> } {
  const batch: Record<string, string[]> = {};
  for (const [op, statements] of Object.entries(ops)) {
    for (const sql of statements) {
      const cols = batchColumns(sql);
      if (cols !== null) batch[op] = cols;
    }
  }
  return { batchColumns: batch };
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

  const { batchColumns: batch } = derive(ops);
  doc.batchColumns = batch;
  writeFileSync(path, JSON.stringify(doc, null, 2) + '\n');
  console.error(
    `  ✓ ${path} — ${Object.keys(batch).length} batch column list(s) derived`,
  );
}

// Run only when INVOKED, so the unit gate can import `derive` and exercise it against the committed
// generated modules with no artifact and no database in the picture.
// @implements BENCH-1
if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void main(process.argv.slice(2));
}
