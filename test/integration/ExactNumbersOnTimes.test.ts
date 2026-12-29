/**
 * A column of days or times that a model declares as DECIMAL or BIGINT. MySQL reads the digits of a text as a day ('240101')
 * or as a time ('100000') there, so a list names the same rows as without the declaration. Live MySQL (:3307); the tables are
 * suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, type Conds } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

const DAYS = { first: '2024-01-01', second: '2024-01-02', third: '2024-01-03', digits: '240101', long: '20240102' };
const TIMES = { first: '10:00:00', second: '10:00:01', third: '10:00:02', digits: '100000', long: '100001' };
const TYPES: [string, typeof DAYS][] = [['DATE', DAYS], ['DATETIME', DAYS], ['TIMESTAMP', DAYS], ['TIME', TIMES]];
const cases = TYPES.flatMap(([type, of]) => (['decimal', 'bigint'] as const).map((family) => [type, family, of] as const));

describe.skipIf(skipIntegrationTests).each(cases)('a %s column declared as %s, on mysql', (type, family, { first, second, third, digits, long }) => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const TABLE = `on_times_${type.toLowerCase()}_${family}_${process.pid}`;

  @model(TABLE)
  class RowModel extends Base {
    @(family === 'decimal' ? column.decimal({ primaryKey: true }) : column.bigint({ primaryKey: true })) at?: never;
    @column({ primaryKey: true }) grp?: string;
    @column() name?: string;
    @column() note?: string;
  }
  const Row = RowModel.asModel();

  const run = (text: string) => Base.execute(text);
  const names = async (where = '1 = 1') => (await run(`SELECT name FROM ${TABLE} WHERE ${where} ORDER BY name`)).rows.map((row) => row.name);
  const texts = (...values: unknown[]) => values as never[];
  // What MySQL makes of digits beside NULL and numbers, and as a key that is joined, depends on the type
  const isTime = type === 'TIME';
  beforeAll(() => Base.transaction(async () => {
    await run(`DROP TABLE IF EXISTS ${TABLE}`);
    await run(`CREATE TABLE ${TABLE} (at ${type}, grp VARCHAR(5), name VARCHAR(10), note VARCHAR(10))`);
  }));
  beforeEach(() => Base.transaction(async () => {
    await run(`DELETE FROM ${TABLE}`);
    await run(`INSERT INTO ${TABLE} VALUES ('${first}', 'g', '1', '-'), ('${second}', 'g', '2', '-'), ('${third}', 'g', '3', '-')`);
  }));
  afterAll(() => Base.transaction(() => run(`DROP TABLE IF EXISTS ${TABLE}`)));

  it.each<[string, () => Conds, string[]]>([
    ['digits and a day', () => [[Row.at, texts(digits, second)]], ['1', '2']],
    ['digits only', () => [['at IN (?, ?)', texts(digits, long)]], ['1', '2']],
    ['digits and NULL', () => [[Row.at, texts(digits, null)]], isTime ? [] : ['1']],
    ['digits and a number', () => [[Row.at, texts(digits, Number(long))]], isTime || type === 'DATE' ? ['1', '2'] : ['1']],
    ['NOT IN of digits and a day', () => [['at NOT IN (?)', texts(digits, second)]], ['3']],
    ['NOT (… IN (?))', () => [['NOT (at IN (?))', texts(digits, second)]], ['3']],
    ['BETWEEN a number and a day', () => [['at BETWEEN ? AND ?', texts(Number(digits), second)]], ['1', '2']],
  ])('%s: found, changed and deleted', async (_what, conditions, named) => {
    expect((await Row.find(conditions(), { order: 'name' })).map((row) => row.name)).toEqual(named);
    await Base.transaction(() => Row.update(conditions(), [[Row.note, 'x']]).then(() => {}));
    expect(await names("note = 'x'")).toEqual(named);
    await Base.transaction(() => Row.delete(conditions()).then(() => {}));
    expect(await names()).toEqual(['1', '2', '3'].filter((name) => !named.includes(name)));
  });

  it('updateMany and findById name the rows of their keys', async () => {
    for (const [key, note] of [[digits, 'x'], [second, 'y']]) await Base.transaction(() => Row.updateMany([[[Row.at, key as never], [Row.note, note]]], { keyColumns: Row.at }).then(() => {}));
    expect(await names("note <> '-'")).toEqual(isTime ? ['2'] : ['1', '2']);
    await Base.transaction(() => Row.updateMany([digits, third].map((key) => [[Row.at, key as never], [Row.grp, 'g'], [Row.note, 'z']]), { keyColumns: [Row.at, Row.grp] }).then(() => {}));
    expect(await names("note = 'z'")).toEqual(isTime ? ['3'] : ['1', '3']);
    expect((await Row.findById({ values: [[digits, 'g'], [second, 'g']] })).map((row) => row.name).sort()).toEqual(isTime ? ['2'] : ['1', '2']);
  });
});

describe.skipIf(skipIntegrationTests).each(['decimal', 'bigint'] as const)('a YEAR column declared as %s, on mysql', (family) => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const TABLE = `on_years_${family}_${process.pid}`;

  @model(TABLE)
  class RowModel extends Base {
    @(family === 'decimal' ? column.decimal({ primaryKey: true }) : column.bigint({ primaryKey: true })) y?: never;
    @column({ primaryKey: true }) grp?: string;
    @column() note?: string;
  }
  const Row = RowModel.asModel();
  const YEARS = ['1970', '1999', '2000', '2024', '2025', '2069'];
  const run = (text: string) => Base.execute(text);
  const years = async (where = '1 = 1') => (await run(`SELECT CONCAT(y) AS y FROM ${TABLE} WHERE ${where} ORDER BY y`)).rows.map((row) => row.y);
  beforeAll(() => Base.transaction(async () => {
    await run(`DROP TABLE IF EXISTS ${TABLE}`);
    await run(`CREATE TABLE ${TABLE} (y YEAR, grp VARCHAR(5), note VARCHAR(5))`);
  }));
  beforeEach(() => Base.transaction(async () => {
    await run(`DELETE FROM ${TABLE}`);
    await run(`INSERT INTO ${TABLE} VALUES ${YEARS.map((y) => `(${y}, 'g', '-')`).join(', ')}`);
  }));
  afterAll(() => Base.transaction(() => run(`DROP TABLE IF EXISTS ${TABLE}`)));

  it.each<[string, unknown[], string[]]>([
    ['two digits', ['24', '25'], ['2024', '2025']], ['the edges of two digits', ['69', '70'], ['1970', '2069']], ['one digit and two zeros', ['0', '99'], ['1999', '2000']], ['four digits and two', ['2024', '25'], ['2024', '2025']],
    ['four digits', ['2024', '2025'], ['2024', '2025']], ['a day', ['2024-01-02', '25'], ['2024', '2025']], ['a number, beside which the digits are a number', ['24', 2025], ['2025']],
  ])('%s: found, changed and deleted', async (_what, values, named) => {
    const list = values as never[];
    expect(await Row.count([[Row.y, list]])).toBe(named.length);
    await Base.transaction(() => Row.update([[Row.y, list]], [[Row.note, 'x']]).then(() => {}));
    expect(await years("note = 'x'")).toEqual(named);
    await Base.transaction(() => Row.delete([['y NOT IN (?)', list]]).then(() => {}));
    expect(await years()).toEqual(named);
  });

  it('a composite key names the rows of its years', async () => {
    expect(await Row.count([[[Row.y, Row.grp], [['2024', 'g'], ['1999', 'g']]]] as never)).toBe(2);
    expect(await Row.findById({ values: [['2024', 'g'], ['1999', 'g']] })).toHaveLength(2);
  });
});
