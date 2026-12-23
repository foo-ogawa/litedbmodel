/** The table of values (`ssot/instances/value-type.yaml`): what each write of `DBModel` saves is what the table names. */
import 'reflect-metadata';
import { afterAll, describe, expect, it } from 'vitest';
import { typesOf, type Sample, type TypeRow } from '../../conformance/matrix/values';
import { DBModel, closeAllPools, column, model, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig } from '../helpers/setup';

const T = `ts_values_${process.pid}`;
type Cells = readonly (readonly [property: unknown, value: unknown])[];
interface Writes {
  create(cells: Cells): Promise<unknown>;
  createMany(rows: readonly Cells[], options?: object): Promise<unknown>;
  updateMany(rows: readonly Cells[], options: object): Promise<unknown>;
}

const DATABASES: readonly (readonly ['mysql' | 'postgres' | 'sqlite', DBConfig, string])[] = [
  ['mysql', mysqlConfig, '<=>'],
  ['postgres', pgConfig, 'IS NOT DISTINCT FROM'],
  ['sqlite', { driver: 'sqlite', database: ':memory:' }, 'IS'],
];

/** What only `DBModel` can be given: a value outside the declared type of generated code, or a type it declares otherwise. */
const only = (name: string, ddl: string, declared: string, family: () => PropertyDecorator, ...values: (number | bigint)[]): TypeRow =>
  ({ on: 'mysql', name, ddl, declared, family, samples: values.map((want) => ({ want, lit: Object.is(want, -0) ? '0' : String(want) })) }) as unknown as TypeRow;
const number = (): PropertyDecorator => column.number() as PropertyDecorator;
const bigint = (): PropertyDecorator => column.bigint() as PropertyDecorator;
const WIDE = [only('wide_n', 'DECIMAL(40,0)', 'NUMERIC', number, 1e25, 5, -0), only('wide_b', 'DECIMAL(40,0)', 'NUMERIC', bigint, 12345678901234567890123n, 2n ** 64n, -1n)];
const DBMODEL_ONLY: Readonly<Record<string, readonly TypeRow[]>> = {
  mysql: [...WIDE, only('unsigned_b', 'BIGINT UNSIGNED', 'BIGINT', bigint, 2n ** 64n - 1n, 2n ** 63n, 1n)],
  postgres: [],
  sqlite: [],
};

/** A JSON column as something the database compares: its own form, for the literal and the written text differ in white space. */
const COMPARED_JSON = { mysql: (c: string) => `CAST(${c} AS CHAR)`, postgres: (c: string) => `${c}::jsonb`, sqlite: (c: string) => `json(${c})` };

/** What an application gives `DBModel` for a value of the table: a JSON column takes the value, MONEY the number, not the text they are read as. */
const given = (type: TypeRow, { want }: Sample): unknown =>
  type.declared.startsWith('JSON') ? JSON.parse(String(want)) : type.declared === 'MONEY' ? String(want).replace(/[$,]/g, '') : want;

describe.each(DATABASES)('%s', (dialect, config, same) => {
  afterAll(closeAllPools);

  it('every value of the table is saved as it is, by create, createMany, updateMany and an upsert', async () => {
    DBModel.setConfig(config);
    // A list is written as an array, not as a value of the table; a JSON value has a row when JavaScript holds it (`null` is the NULL of the column)
    const held = (t: TypeRow): TypeRow => (t.declared.startsWith('JSON') ? { ...t, samples: t.samples.filter(({ want }) => want !== 'null' && !/\d{17}/.test(String(want))) } : t);
    const types = [...typesOf(dialect).filter((t) => !t.declared.endsWith('[]')).map(held), ...DBMODEL_ONLY[dialect]];
    class Values extends DBModel {}
    (column.number({ primaryKey: true }) as PropertyDecorator)(Values.prototype, 'id');
    for (const t of types) t.family()(Values.prototype, t.name);
    model(T)(Values as never);
    const columns = Values as unknown as Record<string, unknown> & Writes;
    const count = Math.max(...types.map((t) => t.samples.length)) + 1; // the last row is NULL everywhere
    const cells = (i: number): Cells => [[columns.id, i], ...types.map((t) => [columns[t.name], t.samples[i] === undefined ? null : given(t, t.samples[i])] as const)];
    const rows = Array.from({ length: count }, (_, i) => cells(i));

    const [wanted, saved] = [`${T}_w`, T];
    for (const table of [wanted, saved]) {
      await DBModel.execute(`DROP TABLE IF EXISTS ${table}`);
      await DBModel.execute(`CREATE TABLE ${table} (id INT PRIMARY KEY, ${types.map((t) => `${t.name} ${t.ddl}`).join(', ')})`);
    }
    for (let i = 0; i < count; i++) await DBModel.execute(`INSERT INTO ${wanted} VALUES (${[i, ...types.map((t) => t.samples[i]?.lit ?? 'NULL')].join(', ')})`);
    /** The columns, with the row, in which the database finds another value than the literal of the table gave. */
    const differences = async (): Promise<string[]> => {
      const text = (t: TypeRow, from: string): string => (t.declared.startsWith('JSON') ? COMPARED_JSON[dialect](`${from}.${t.name}`) : `${from}.${t.name}`);
      const { rows: found } = await DBModel.execute(`SELECT w.id, ${types.map((t) => `CASE WHEN ${text(t, 's')} ${same} ${text(t, 'w')} THEN 0 ELSE 1 END AS ${t.name}`).join(', ')} FROM ${wanted} w LEFT JOIN ${saved} s ON s.id = w.id ORDER BY w.id`);
      return (found as Record<string, unknown>[]).flatMap((r) => types.filter((t) => Number(r[t.name]) !== 0).map((t) => `${t.ddl}: ${t.samples[Number(r.id)]?.lit ?? 'NULL'}`));
    };
    const empty = (): Promise<unknown> => DBModel.execute(`UPDATE ${saved} SET ${types.map((t) => `${t.name} = NULL`).join(', ')}`);

    await DBModel.transaction(async () => { for (const row of rows) await columns.create(row); });
    expect(await differences(), 'create').toEqual([]);
    await empty();
    await DBModel.transaction(() => columns.updateMany(rows, { keyColumns: [columns.id] }));
    expect(await differences(), 'updateMany').toEqual([]);
    await empty();
    await DBModel.transaction(() => columns.createMany(rows, { onConflict: [columns.id], onConflictUpdate: 'all' }));
    expect(await differences(), 'an upsert').toEqual([]);
    await DBModel.execute(`DELETE FROM ${saved}`);
    await DBModel.transaction(() => columns.createMany(rows));
    expect(await differences(), 'createMany').toEqual([]);
    for (const table of [wanted, saved]) await DBModel.execute(`DROP TABLE ${table}`);
  });
});
