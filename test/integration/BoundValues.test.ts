/**
 * Every kind of value a method takes, holds as a constant, and reads: called as written, and with the generated code.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { Middleware } from '../../src';
import { boundAndDirect, DIALECTS, type Dialect } from '../helpers/bound';
import { Row, Values } from '../scp/values-repo';

const TABLES = ['val_rows', 'val_owners'];
const schema = (dialect: Dialect): string[] => {
  const at = { postgres: 'TIMESTAMPTZ(3)', mysql: 'DATETIME(3)', sqlite: 'TEXT' }[dialect];
  // MySQL keeps a time without its zone: the driver writes it as the one of the process.
  const local = new Date('2026-01-02T03:04:05.678Z').toLocaleString('sv');
  const T = { postgres: "'2026-01-02T03:04:05.678Z'", mysql: `'${local}.678'`, sqlite: "'2026-01-02T03:04:05.678Z'" }[dialect];
  return [
    ...TABLES.map((t) => `DROP TABLE IF EXISTS ${t}`),
    `CREATE TABLE val_rows (id INT PRIMARY KEY, kind VARCHAR(9), n BIGINT, score DOUBLE PRECISION, flag BOOLEAN, at ${at}, day DATE, note TEXT, __rev BIGINT, _mark VARCHAR(9))`,
    'CREATE TABLE val_owners (id INT PRIMARY KEY, name VARCHAR(9))',
    `INSERT INTO val_rows VALUES
      (1, 'x', 1, 1.0, TRUE, ${T}, '2000-01-02', 'one', 7, 'a'),
      (2, 'y', 2, 1.5, FALSE, ${T}, NULL, NULL, 7, 'b'),
      (3, 'x', 2, 2.5, TRUE, NULL, NULL, NULL, 8, 'a'),
      (4, 'z', 1, NULL, NULL, ${T}, NULL, 'four', NULL, NULL)`,
    "INSERT INTO val_owners VALUES (1, 'a'), (2, 'b')",
  ];
};

// @verifies GEN-4-01, GEN-2-01, COND-7-01
describe.each(DIALECTS)('%s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/scp/values-repo.ts', behavior: 'Values', target: Values, tables: TABLES, schema, loaded: { owners: ['rows'] },
    calls: {
      byText: [['x'], [''], [null]],
      byInteger: [[2n], [0n]],
      byFloat: [[1.5], [0], [null]],
      byFlag: [[true], [false], [null]],
      byList: [[[1n, 2n]], [[]]],
      bySome: [[[1n, 2n]], [[]]],
      unless: [['', 0n, false], ['x', 0n, true], ['x', 1n, true]],
      both: [['x', 2n], ['x', 0n], ['', 2n], ['', 0n]],
      recent: [[]],
      owners: [[]],
      view: [[]],
      lists: [[]],
      noneOf: [[]],
      notOfNone: [[]],
      notOf: [[[1n], ['x']], [[], ['x']], [[1n], []], [[], []]],
      byRevision: [[7n, 'a'], [9n, 'a']],
      bump: [[7n, 9n]],
      removeRevision: [[7n]],
    },
  }, dialect);

  it('reads the rows its conditions name', async () => {
    await Middleware.run(async () => {
      await seed();
      for (const m of [own, methods]) {
        const ids = async (name: string, ...args: unknown[]): Promise<unknown[]> => ((await m[name](...args)) as { id: bigint }[]).map((r) => r.id);
        expect(await ids('byText', '')).toEqual([1n, 2n, 3n, 4n]);
        expect(await ids('byList', [])).toEqual([]);
        expect(await ids('bySome', [])).toEqual([1n, 2n, 3n, 4n]);
        expect(await ids('recent')).toEqual([1n, 2n]);
        expect(await ids('view')).toEqual([1n, 4n]);
        expect(await ids('lists')).toEqual([1n, 2n]);
        expect(await ids('byRevision', 7n, 'a')).toEqual([1n]);
        const owners = (await m.owners()) as { rows: Promise<{ id: bigint }[]> }[];
        expect(await Promise.all(owners.map(async (o) => (await o.rows).map((r) => r.id)))).toEqual([[1n], []]);
      }
      const [row] = await Row.find([[Row.id, 1n]]);
      expect(row.toObject()).toMatchObject({ __rev: 7n, _mark: 'a' });
      expect(row.toObject()).not.toHaveProperty('_deferredContext');
    });
  });
});
