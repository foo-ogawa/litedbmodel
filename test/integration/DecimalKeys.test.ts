/**
 * A key declared a decimal finds and returns the rows its values name on MySQL, whatever the column is: one of numbers, of texts or
 * of times, in `DBModel` and in the generated code, which does not know the values when its statement is made.
 *
 * Requires live MySQL (:3307): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect } from '../helpers/bound';
import { DecimalKeysRepo } from './authored/decimal-keys-repo';

type Repo = { [K in keyof typeof DecimalKeysRepo]: (...args: never[]) => Promise<unknown> };
/** Of a type: a key that stands beside, and those that are written, as they are given and as the table has them. */
const TYPES: Readonly<Record<string, readonly [string, readonly (readonly [string, string])[]]>> = {
  DATE: ['2024-01-05', [['2024-01-01', '2024-01-01'], ['20240102', '2024-01-02'], ['240103', '2024-01-03']]],
  'DATETIME(6)': ['2024-01-05 00:00:00.000000', [['2024-01-01 10:00:00', '2024-01-01 10:00:00.000000'], ['20240102000000', '2024-01-02 00:00:00.000000'], ['2024-01-03 00:00:00.000001', '2024-01-03 00:00:00.000001']]],
  TIMESTAMP: ['2024-01-05 00:00:00', [['2024-01-01 10:00:00', '2024-01-01 10:00:00'], ['2024-01-02', '2024-01-02 00:00:00']]],
  TIME: ['14:00:00', [['12:00:00', '12:00:00'], ['13:00:01', '13:00:01']]],
  'DECIMAL(40,10)': ['12345678901234567890.0000000002', [['001', '1.0000000000'], ['1.5', '1.5000000000'], ['1e2', '100.0000000000'], ['12345678901234567890.0000000001', '12345678901234567890.0000000001']]],
  'DECIMAL(20,0)': ['12345678901234567883', [['12345678901234567881', '12345678901234567881'], ['12345678901234567882', '12345678901234567882']]],
  'DECIMAL(20,2)': ['12345678901234567.83', [['12345678901234567.81', '12345678901234567.81'], ['12345678901234567.82', '12345678901234567.82']]],
  BIGINT: ['1234567890123456790', [['2', '2'], ['1234567890123456789', '1234567890123456789']]],
  'BIGINT UNSIGNED': ['9007199254740993', [['1', '1'], ['9007199254740992', '9007199254740992']]],
  DOUBLE: ['3', [['0.1', '0.1'], ['2', '2'], ['1234567890123456789', '1234567890123456800']]],
  'VARCHAR(40)': ['1', [['001', '001'], ['1.0', '1.0'], ['+2', '+2'], ['1e5', '1e5'], ['12345678901234567890', '12345678901234567890']]],
  "ENUM('10','20','30')": ['20', [['10', '10'], ['30', '30']]],
  "SET('10','20','30')": ['20', [['10', '10'], ['30', '30']]],
};

// @verifies CRUD-4-1, SQL-2, COL-3
describe('a key declared a decimal on MySQL', () => {
  const { methods } = boundAndDirect({
    source: 'test/integration/authored/decimal-keys-repo.ts', behavior: 'DecimalKeysRepo', target: DecimalKeysRepo, tables: ['dk_rows', 'dk_pairs'], schema: () => [], calls: {},
  }, 'mysql');
  const direct = Object.fromEntries((['create', 'upsert', 'ignore', 'rename', 'among', 'firstAmong', 'notAmong', 'either', 'createPairs', 'upsertPairs'] as const).map((name) => [name, DecimalKeysRepo[name]]));

  describe.each(Object.entries(TYPES))('%s', (type, [beside, keys]) => {
    const given = keys.map(([id]) => id);
    const kept = keys.map(([, id]) => id).sort();
    const values = async (made: Promise<unknown>): Promise<string[]> => ((await made) as { values: unknown[][] }).values.map((key) => key.map(String).join('/')).sort();
    const found = async (rows: Promise<unknown>): Promise<string[]> => ((await rows) as { id: unknown }[]).map((row) => String(row.id)).sort();

    it.each(['DBModel', 'generated code'])('%s', async (of) => {
      const run = (of === 'DBModel' ? direct : methods) as unknown as Repo;
      const call = (name: keyof Repo, ...args: unknown[]): Promise<unknown> => DBModel.transaction(() => run[name](...(args as never[])));
      await Middleware.run(async () => {
        for (const [table, columns] of [['dk_rows', `id ${type} PRIMARY KEY`], ['dk_pairs', `a ${type}, b ${type}, PRIMARY KEY (a, b)`]]) {
          await DBModel.execute(`DROP TABLE IF EXISTS ${table}`);
          await DBModel.execute(`CREATE TABLE ${table} (${columns.replace(', PRIMARY', ', note VARCHAR(20), PRIMARY')}${table === 'dk_rows' ? ', note VARCHAR(20)' : ''})`);
        }
        await DBModel.execute("INSERT INTO dk_rows VALUES (?, 'beside')", [beside]);
        const rows = (note: string) => given.map((id) => ({ id, note }));
        expect(await values(call('create', rows('new'))), 'createMany').toEqual(kept);
        expect(await values(call('upsert', rows('again'))), 'upsert').toEqual(kept);
        expect(await values(call('ignore', rows('none'))), 'ignore').toEqual([]);
        expect(await values(call('rename', rows('renamed'))), 'updateMany').toEqual(kept);
        expect((await DBModel.execute('SELECT note, COUNT(*) AS n FROM dk_rows GROUP BY note ORDER BY note')).rows).toEqual([{ note: 'beside', n: 1n }, { note: 'renamed', n: BigInt(keys.length) }]);
        expect(await found(call('among', given)), 'IN').toEqual(kept);
        expect(await found(call('firstAmong', given, 9)), 'IN with a limit').toEqual(kept);
        expect(await found(call('notAmong', given)), 'NOT IN').toEqual([beside]);
        expect(await found(call('either', given, 'none')), 'OR').toEqual(kept);
        // A day is not the times of it, though MySQL finds it by the text of one in a subquery.
        if (type === 'DATE') for (const time of ['20240101100000', '2024-01-01 10:00:00']) {
          expect(await found(call('among', [time, beside])), 'IN a time of the day').toEqual([beside]);
          expect(await found(call('notAmong', [time, beside])), 'NOT IN a time of the day').toEqual(kept);
          expect(await found(call('either', [time, beside], 'none')), 'OR of a time of the day').toEqual([beside]);
        }
        const pairs = given.map((a) => ({ a, b: given[0], note: 'new' }));
        const both = keys.map(([, id]) => `${id}/${keys[0][1]}`).sort();
        expect(await values(call('createPairs', pairs)), 'createMany of pairs').toEqual(both);
        expect(await values(call('upsertPairs', pairs)), 'upsert of pairs').toEqual(both);
      });
    });
  });
});
