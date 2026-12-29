/**
 * MySQL: `updateMany` sends its rows as `VALUES ROW(...)`, where MySQL gives a column one type for every row. The digits of
 * a large integer must not depend on the number another row has. Live MySQL (:3307).
 */

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, column, model } from '../../src';
import type { ColumnsOf } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

const Base = DBModel.createDBBase(mysqlConfig);
const AMOUNTS = `mud_amounts_${process.pid}`;

@model(AMOUNTS)
class AmountModel extends Base {
  @column({ primaryKey: true }) id?: number;
  @column.custom<unknown>((v) => v, (v) => v) amount?: unknown;
  @column() note?: string;
}
const Amount = AmountModel as typeof AmountModel & ColumnsOf<AmountModel>;

describe.skipIf(skipIntegrationTests)('MySQL updateMany: digits of large integers', () => {
  const run = (sql: string) => Base.transaction(() => Base.execute(sql));
  beforeAll(async () => {
    await run(`DROP TABLE IF EXISTS ${AMOUNTS}`);
    await run(`CREATE TABLE ${AMOUNTS} (id INT PRIMARY KEY, amount DECIMAL(65,30), note VARCHAR(20))`);
  });
  afterAll(() => run(`DROP TABLE IF EXISTS ${AMOUNTS}`));

  const LARGE = 18446744073709551614n;
  const others: [unknown, string][] = [
    [1e-7, '0.0000001'],
    [-1e-7, '-0.0000001'],
    [1e21, '1000000000000000000000'],
    [1e30, '1000000000000000000000000000000'],
    [1.5, '1.5'],
    [7, '7'],
    [-(2n ** 63n), '-9223372036854775808'],
    [null, 'NULL'],
  ];
  it.each(others)('beside %s', async (other, text) => {
    await run(`DELETE FROM ${AMOUNTS}`);
    await run(`INSERT INTO ${AMOUNTS} (id) VALUES (1), (2)`);
    const row = (id: number, amount: unknown) => [[Amount.id, id], [Amount.amount, amount], [Amount.note, `n${id}`]] as never;
    await Base.transaction(() => Amount.updateMany([row(1, LARGE), row(2, other)], { keyColumns: [Amount.id] }));
    const { rows } = await Base.execute(`SELECT IFNULL(CAST(amount AS CHAR), 'NULL') AS amount, note FROM ${AMOUNTS} ORDER BY id`);
    expect(rows.map((r) => String(r.amount).replace(/\.0+$|(\.\d*?[1-9])0+$/, '$1'))).toEqual([String(LARGE), text]);
    expect(rows.map((r) => r.note)).toEqual(['n1', 'n2']);
  });
});
