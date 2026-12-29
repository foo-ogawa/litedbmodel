/**
 * Two kinds of condition of one column (`{ ...User.age.gt(…), ...User.age.lt(…) }`) are both part of the statement, whichever
 * the two are, for a column whose values a statement casts and for one whose it does not.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, model, type ColumnsOf, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig } from '../helpers/setup';

const CONFIG: Record<string, DBConfig> = { postgres: pgConfig, mysql: mysqlConfig, sqlite: { driver: 'sqlite', database: ':memory:' } };
const UUID = [1, 2, 3, 4].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const ROWS = [
  { id: 1n, n: 10n, u: UUID[0], d: '2000-01-01', b: false, t: 'a' },
  { id: 2n, n: 20n, u: UUID[1], d: '2000-01-02', b: true, t: 'b' },
  { id: 3n, n: 30n, u: UUID[2], d: '2000-01-03', b: false, t: 'c' },
  { id: 4n, n: 40n, u: UUID[3], d: '2000-01-04', b: true, t: 'd' },
];
type Name = 'n' | 'u' | 'd' | 'b' | 't';
/** The two values the conditions of a column are made with, and the type a statement casts them to. */
const COLUMNS: Record<Name, { values: [Comparable, Comparable]; cast?: string }> = {
  n: { values: [20n, 30n], cast: 'bigint' },
  u: { values: [UUID[1], UUID[2]], cast: 'uuid' },
  d: { values: ['2000-01-02', '2000-01-03'], cast: 'date' },
  b: { values: [true, false], cast: 'boolean' },
  t: { values: ['b', 'c'] },
};
type Comparable = string | bigint | boolean;
type Values = [Comparable, Comparable];
/** A list is one parameter; on MySQL each of its `n` values is. */
function member(c: string, p: string, dialect: string, n = 2): string {
  if (dialect === 'postgres') return `${c} = ANY(${p === '?' ? p : `${p}[]`})`;
  return dialect === 'sqlite' ? `${c} IN (SELECT +value FROM json_each(?))` : `${c} IN (${Array(n).fill('?').join(', ')})`;
}
/** The same for none of the one value of a list. */
function noMember(c: string, p: string, dialect: string): string {
  return member(c, p, dialect, 1).replace(' = ANY(', ' <> ALL(').replace(' IN (', ' NOT IN (');
}
/** Each kind of condition: how the column makes it, its text, and the rows it holds for. */
const KINDS: Record<string, { make: (c: AnyColumn, v: Values) => Record<string, unknown>; text: (c: string, p: string, dialect: string) => string; holds: (x: Comparable, v: Values) => boolean }> = {
  eq: { make: (c, [v]) => c.eq(v), text: (c, p) => `${c} = ${p}`, holds: (x, [v]) => x === v },
  ne: { make: (c, [, v]) => c.ne(v), text: (c, p) => `${c} != ${p}`, holds: (x, [, v]) => x !== v },
  gt: { make: (c, [v]) => c.gt(v), text: (c, p) => `${c} > ${p}`, holds: (x, [v]) => x > v },
  gte: { make: (c, [, v]) => c.gte(v), text: (c, p) => `${c} >= ${p}`, holds: (x, [, v]) => x >= v },
  lt: { make: (c, [, v]) => c.lt(v), text: (c, p) => `${c} < ${p}`, holds: (x, [, v]) => x < v },
  lte: { make: (c, [v]) => c.lte(v), text: (c, p) => `${c} <= ${p}`, holds: (x, [v]) => x <= v },
  in: { make: (c, v) => c.in(v), text: (c, p, dialect) => member(c, p, dialect), holds: (x, v) => v.includes(x) },
  notIn: { make: (c, [v]) => c.notIn([v]), text: noMember, holds: (x, [v]) => x !== v },
  isNull: { make: (c) => c.isNull(), text: (c) => `${c} IS NULL`, holds: () => false },
  isNotNull: { make: (c) => c.isNotNull(), text: (c) => `${c} IS NOT NULL`, holds: () => true },
};
type AnyColumn = Record<'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte', (v: Comparable) => Record<string, unknown>> &
  Record<'in' | 'notIn', (v: Comparable[]) => Record<string, unknown>> &
  Record<'isNull' | 'isNotNull', () => Record<string, unknown>>;
const NAMES = Object.keys(KINDS);
const PAIRS = NAMES.flatMap((a, i) => NAMES.slice(i + 1).map((b) => [a, b] as const));

// @verifies COND-7, COND-10, COND-7-01, RAW-3, FR-021-01
describe.each(Object.keys(CONFIG))('two conditions of one column (%s)', (dialect) => {
  const Base = DBModel.createDBBase(CONFIG[dialect]);
  @model('cc_items')
  class ItemModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() n?: bigint;
    @column.uuid() u?: string;
    @column.date() d?: string;
    @column.boolean() b?: boolean;
    @column.text() t?: string;
  }
  const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

  beforeAll(async () => {
    await Base.execute('DROP TABLE IF EXISTS cc_items');
    await Base.execute(`CREATE TABLE cc_items (id BIGINT PRIMARY KEY, n BIGINT, u ${dialect === 'postgres' ? 'UUID' : 'CHAR(36)'}, d DATE, b BOOLEAN, t VARCHAR(9))`);
    await Base.transaction(() => Item.createMany([[[Item.id, 5n]]]));
    await Base.transaction(() => Item.createMany(ROWS.map((r) => [[Item.id, r.id], [Item.n, r.n], [Item.u, r.u], [Item.d, r.d], [Item.b, r.b], [Item.t, r.t]] as const)));
  });
  afterAll(async () => {
    await Base.execute('DROP TABLE cc_items');
    await closeAllPools();
  });

  it.each(Object.keys(COLUMNS) as Name[])('%s', async (name) => {
    const { values, cast } = COLUMNS[name];
    const placeholder = dialect === 'postgres' && cast !== undefined ? `?::${cast}` : '?';
    for (const [a, b] of PAIRS) {
      const conditions = { ...KINDS[a].make(Item[name] as unknown as AnyColumn, values), ...KINDS[b].make(Item[name] as unknown as AnyColumn, values) };
      const { sql, params } = Item.buildSelectSQL(conditions as never, { select: 'id', order: 'id' });
      const what = `${name}: ${a} and ${b}`;
      expect(sql, what).toBe(`SELECT id FROM cc_items WHERE ${KINDS[a].text(name, placeholder, dialect)} AND ${KINDS[b].text(name, placeholder, dialect)} ORDER BY id`);

      const ids = ROWS.filter((r) => KINDS[a].holds(r[name], values) && KINDS[b].holds(r[name], values)).map((r) => r.id);
      // The row of NULLs: `IS NULL` alone holds for it, and every other kind is not `IS NULL`.
      expect((await Item.query(sql, params)).map((r) => r.id), what).toEqual(ids);
    }
  });
});
