/**
 * The cross-lang bench cells hold NO SQL and NO values of their own (#172).
 *
 * SQL is a property of the DIALECT and the values are a property of the OP; neither is a property of the
 * language. Before this, each of the ten cells (5 languages × native/sdk, TypeScript sharing one input
 * table across its three modes) spelled both out for itself, and two had already drifted with every gate
 * green: `findUnique` ran on `user500@example.com` in go/TypeScript and `user1@example.com` in
 * rust-native/python/php — rust's own two cells disagreeing with each other — and `updateMany` sent
 * `Many 1…Many 10` from every native cell and `Many 0…Many 9` from every SDK cell but TypeScript's. Both
 * move the same NUMBER of rows, so rows/op parity, the only cross-cell check there was, passed on all of
 * it. The MySQL RETURNING recovery had been hand-copied into all five SDK cells and all five were wrong
 * against the runtime they are the baseline FOR.
 *
 * So the run-time check (`run-cells.sh`'s verify phase, which holds the ten cells to the same statements
 * and rows before anything is timed) is backed by a STATIC one: a cell cannot name a value or a table.
 *
 * Both clauses read their needles from the SSoT rather than from a list kept here, so a value added to
 * `contract.ts` is guarded the moment it is declared. Neither clause interprets comment or string syntax
 * — a scanner that models five languages' lexers is the thing #222 (A) deleted 361 lines of — so a SQL
 * word or a value in a COMMENT fails too. That is the red direction: the explanation belongs beside the
 * value it explains, which is `contract.ts`.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ORM_OPS, ORM_OP_INPUT, type OrmDialect, type OrmOpInputValue } from '../../benchmark/crosslang/contract.js';
import { derive, generatedStatements } from '../../benchmark/crosslang/derive-ops.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

/**
 * The nine cells whose numbers the report divides (native ÷ sdk). Every one of them must take its
 * statements and its values from `.setup/<dialect>.json`.
 */
const CELLS = [
  'go/lm_bench/lm_orm_native/main.go',
  'go/lm_bench/lm_orm/main.go',
  'rust/orm_bench/src/main.rs',
  'rust/orm_bench_sdk/src/main.rs',
  'python/orm_bench/main.py',
  'python/orm_bench_sdk/main.py',
  'php/orm_bench/OrmBench.php',
  'php/orm_bench_sdk/main.php',
  'benchmark/crosslang/ts-cell/mode-sdk.ts',
  'benchmark/crosslang/ts-cell/mode-library.ts',
  'benchmark/crosslang/call.ts',
];

/** The operations: they declare the models, which name the tables, and hold neither a value nor another mention of a table. */
const OPERATIONS = 'benchmark/crosslang/behaviors.ts';

/** Every string a declared input carries, records included. */
function declaredStrings(value: OrmOpInputValue): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [];
  return value.flatMap((record) => Object.values(record).filter((v): v is string => typeof v === 'string'));
}

/**
 * What a cell must not contain, for one declared value. `{it}` is a hole, so the fragments around it are
 * what a cell could have hard-coded; a fragment long enough to be distinctive is forbidden bare, and a
 * short one (`New`, `NC`, `Del`) only in the quoted form every one of the five languages writes a string
 * literal in — bare, `NC` would match the word inside `nestedCreate`.
 */
function needlesFor(value: string): string[] {
  return value
    .split('{it}')
    .filter((fragment) => fragment.length > 0)
    .flatMap((fragment) => (fragment.length >= 5 ? [fragment] : [`"${fragment}"`, `'${fragment}'`]));
}

// @verifies CR-009-01, CR-017-01
describe('cross-lang bench: one source for every statement and every value (#172)', () => {
  const inputStrings = [...new Set(ORM_OPS.flatMap((op) => Object.values(op.input).flatMap(declaredStrings)))];

  it('declares an input scope for every op on the axis', () => {
    for (const op of ORM_OPS) expect(ORM_OP_INPUT[op.id], `op ${op.id}`).toBeDefined();
    expect(Object.keys(ORM_OP_INPUT)).toHaveLength(ORM_OPS.length);
  });

  it('declares the values in contract.ts and nowhere else', () => {
    // Anti-vacuity: this clause is only worth anything if there ARE needles, and in particular the two
    // that drifted. They are computed in `contract.ts` (`userRows`/`userPatches` build the batch records),
    // so the check is on the DECLARED set, not on the file's source text.
    expect(inputStrings).toContain('user500@example.com');
    expect(inputStrings).toContain('Many 1');
    expect(inputStrings.length).toBeGreaterThanOrEqual(19);

    const offenders: string[] = [];
    for (const cell of [...CELLS, OPERATIONS]) {
      const text = read(cell);
      for (const value of inputStrings) {
        for (const needle of needlesFor(value)) {
          if (text.includes(needle)) offenders.push(`${cell} holds ${JSON.stringify(needle)} (declared for an op in contract.ts)`);
        }
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('names no table in a cell — SQL comes from the captured artifact', () => {
    const tables = [...new Set(read('benchmark/crosslang/orm-domain.ts').match(/benchmark_[a-z_]+/g) ?? [])];
    expect(tables.length, 'orm-domain.ts should name the fixture tables').toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const cell of CELLS) {
      const text = read(cell);
      for (const table of tables) if (text.includes(table)) offenders.push(`${cell} names the table ${table}`);
    }
    const operations = read(OPERATIONS);
    expect(operations.split('@model(').length - 1, `the models of ${OPERATIONS}`).toBe(6);
    for (const table of tables) {
      const total = operations.split(table).length - 1;
      const declared = operations.split(`@model('${table}')`).length - 1;
      if (total !== declared) offenders.push(`${OPERATIONS} names ${table} outside a @model() declaration`);
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });
});

// @verifies CRUD-4-1, CR-017-01
describe('cross-lang bench: the MySQL RETURNING recovery is derived, never copied (#172)', () => {
  /** The statements the generated code gives its leaves, by operation. */
  async function statements(dialect: OrmDialect): Promise<Record<string, string[]>> {
    const ran = await generatedStatements(dialect);
    expect(Object.keys(ran)).toEqual(ORM_OPS.map((op) => op.id));
    for (const [op, of] of Object.entries(ran)) expect(of.length, `${op} on ${dialect} runs a statement`).toBeGreaterThan(0);
    return Object.fromEntries(Object.entries(ran).map(([op, of]) => [op, of.map((s) => s.sql)]));
  }

  it('derives exactly what the runtime issues for every RETURNING write', async () => {
    const { recover } = await derive(await statements('mysql'), 'mysql');
    const [upserted, created] = ['upsert', 'nestedCreate'].map((op) => ({ ...recover[op][0]! }));
    expect(Object.keys(recover).sort()).toEqual(['delete', 'nestedCreate', 'nestedUpsert', 'upsert']);
    expect([recover.nestedUpsert[0], recover.delete[0]]).toEqual([upserted, created]);

    // What `src/scp/makesql/mysql-returning.ts` makes for this model's writes. A change there that the cells would silently stop
    // matching turns this red.
    expect([upserted, created]).toEqual([
      {
        writeSql:
          'INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)',
        selectSql: 'SELECT id FROM benchmark_users WHERE email = ? ORDER BY id',
        binds: [0],
        idColumn: '',
      },
      {
        writeSql: 'INSERT INTO benchmark_users (email, name) VALUES (?, ?)',
        selectSql: '',
        binds: [],
        idColumn: 'id',
      },
    ]);
  });

  it('derives no recovery for the dialects that execute RETURNING themselves', async () => {
    for (const dialect of ['postgres', 'sqlite'] as const) expect(Object.keys((await derive(await statements(dialect), dialect)).recover), dialect).toEqual([]);
  });

  it('reads each batch write column list off the statement, in the order it binds them', async () => {
    // PostgreSQL binds one array PER COLUMN, so the order is the statement's.
    const { batchColumns } = await derive(await statements('postgres'), 'postgres');
    expect(batchColumns).toEqual({ createMany: ['email', 'name'], upsertMany: ['email', 'name'], updateMany: ['id', 'name'] });
  });
});
