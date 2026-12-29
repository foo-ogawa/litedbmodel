/**
 * The ways a condition and a key are written, on DECIMAL and BIGINT columns: each names the rows that hold exactly its
 * numbers. The rows hold neighbouring numbers, and no column has an index, so that MySQL compares each row.
 * Live MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, hasMany, sql, dbCastIn, dbIn, dbTupleIn, type Conds, type SelectOptions } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

const [A, B, C] = ['1234567890123456789', '1234567890123456790', '1234567890123456791'];
const NINES = '9'.repeat(65);
/** 10 to the power `exponent`, plus `last`. */
const power = (exponent: number, last = 0) => `1${'0'.repeat(exponent - 1)}${last}`;
/** The types of the values of a column take these as they come from outside of them. */
const given = (...values: unknown[]) => values as never[];

describe.skipIf(skipIntegrationTests)('the forms of conditions and keys on exact numbers, on mysql', () => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const [DECS, BIGS, WIDES, SCALED, OTHERS, KIDS, PARENTS] = ['dec', 'big', 'wide', 'scaled', 'other', 'kid', 'parent'].map((name) => `forms_${name}_${process.pid}`);

  @model(DECS)
  class DecModel extends Base {
    @column.decimal() code?: string;
    @column.decimal() c2?: string;
    @column() grp?: string;
    @column() note?: string;
  }
  const Dec = DecModel.asModel();

  @model(BIGS)
  class BigModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.decimal() c2?: string;
    @column() grp?: string;
    @column() note?: string;
  }
  const Big = BigModel.asModel();

  @model(WIDES)
  class WideModel extends Base {
    @column.decimal({ primaryKey: true }) code?: string;
    @column() grp?: string;
    @column() note?: string;
  }
  const Wide = WideModel.asModel();

  @model(SCALED)
  class ScaledModel extends Base {
    @column.decimal({ primaryKey: true }) code?: string;
    @column() grp?: string;
    @column() note?: string;
  }
  const Scaled = ScaledModel.asModel();

  @model(OTHERS)
  class OtherModel extends Base {
    @column.decimal() amount?: string;
    @column() label?: string;
  }
  const Other = OtherModel.asModel();

  @model(KIDS)
  class KidModel extends Base {
    @column.number() id?: number;
    @column.decimal() d1?: string;
    @column.decimal() d2?: string;
    @column() note?: string;
  }
  const Kid = KidModel.asModel();

  @model(PARENTS)
  class ParentModel extends Base {
    @column.decimal({ primaryKey: true }) code?: string;
    @column.decimal() c2?: string;
    @column() note?: string;
    @hasMany(() => [[Parent.code, Kid.d1], [Parent.c2, Kid.d2]]) declare pair: Promise<KidModel[]>;
    @hasMany(() => [[Parent.code, Kid.d1], [Parent.c2, Kid.d2]], { limit: 5 }) declare pairLimit: Promise<KidModel[]>;
  }
  const Parent = ParentModel.asModel();

  const run = (text: string) => Base.execute(text);
  const tables = [DECS, BIGS, WIDES, SCALED, OTHERS, KIDS, PARENTS];
  const drop = async () => { for (const table of tables) await run(`DROP TABLE IF EXISTS ${table}`); };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await run(`CREATE TABLE ${DECS} (code DECIMAL(20,0), c2 DECIMAL(20,0), grp VARCHAR(5), note VARCHAR(10))`);
    await run(`CREATE TABLE ${BIGS} (id BIGINT, c2 DECIMAL(20,0), grp VARCHAR(5), note VARCHAR(10))`);
    await run(`CREATE TABLE ${WIDES} (code DECIMAL(65,0), grp VARCHAR(5), note VARCHAR(10))`);
    await run(`CREATE TABLE ${SCALED} (code DECIMAL(40,30), grp VARCHAR(5), note VARCHAR(10))`);
    await run(`CREATE TABLE ${OTHERS} (amount DECIMAL(20,0), label VARCHAR(10))`);
    await run(`CREATE TABLE ${KIDS} (id INT, d1 DECIMAL(20,0), d2 DECIMAL(20,0), note VARCHAR(10))`);
    await run(`CREATE TABLE ${PARENTS} (code DECIMAL(20,0), c2 DECIMAL(20,0), note VARCHAR(10))`);
  }));
  beforeEach(() => Base.transaction(async () => {
    for (const table of tables) await run(`DELETE FROM ${table}`);
    await run(`INSERT INTO ${DECS} VALUES (${A},${A},'g','a'),(${B},${B},'g','b'),(${C},${C},'g','c'),(0,0,'g','z')`);
    await run(`INSERT INTO ${BIGS} VALUES (${A},${A},'g','a'),(${B},${B},'g','b'),(${C},${C},'g','c'),(0,0,'g','z'),(1,1,'g','one'),(9223372036854775807,1,'g','max')`);
    await run(`INSERT INTO ${WIDES} VALUES (${NINES},'g','max'),(${power(36)},'g','e36'),(${power(36, 1)},'g','e36n'),(${power(21)},'g','e21'),(${power(21, 1)},'g','e21n'),(0,'g','z'),(${A},'g','a')`);
    await run(`INSERT INTO ${SCALED} VALUES (0.0000001,'g','t'),(0.000000100000000000000000001,'g','tn'),(0,'g','z'),(1,'g','one')`);
    await run(`INSERT INTO ${OTHERS} VALUES (${A},'a'),(${B},'b'),(${C},'c'),(0,'z')`);
    await run(`INSERT INTO ${KIDS} VALUES (1,${A},${A},'a'),(2,${B},${B},'b'),(3,${C},${C},'c'),(4,${A},${B},'ab')`);
    await run(`INSERT INTO ${PARENTS} VALUES (${A},${A},'a'),(${C},${C},'c')`);
  }));
  afterAll(() => Base.transaction(drop));

  const of = (rows: readonly object[]) => rows.map((row) => String((row as { note?: string }).note)).sort().join(',');
  const notes = async (table: string, where: string) => (await run(`SELECT note FROM ${table} WHERE ${where} ORDER BY note`)).rows.map((row) => row.note).join(',');
  const join = `JOIN ${OTHERS} ON ${OTHERS}.label = ${DECS}.note`;
  const joined: SelectOptions = { select: `${DECS}.*`, join };

  it.each<[string, () => Conds, string]>([
    ['one column of a composite key', () => [[[Dec.code], [[A], [C]]]], 'a,c'],
    ['one column of a composite key, a number among texts', () => [[[Dec.code], given([A], [7])]], 'a'],
    ['dbTupleIn() of one column', () => [['__tuple__', dbTupleIn(['code'], [[A], [C]])]], 'a,c'],
    ['composite keys of DECIMAL', () => [[[Dec.code, Dec.c2], [[A, A], [C, C]]]], 'a,c'],
    ['list and another ?', () => [['code IN (?) AND grp = ?', [[A, C], 'g']]], 'a,c'],
    ['another ? and a list', () => [['grp = ? AND code IN (?, ?)', ['g', A, C]]], 'a,c'],
    ['rows written as text', () => [['(code, grp) IN ((?, ?), (?, ?))', [A, 'g', C, 'g']]], 'a,c'],
  ])('%s', async (_what, conditions, named) => {
    expect(of(await Dec.find(conditions() as never))).toBe(named);
  });

  // The list is compared with the whole of what stands before IN, not with the column next to it
  it.each<[string, unknown, string]>([
    ['c2 - code IN (?)', given('0', '5'), 'a,b,c,z'],
    ['c2 - code IN (?, ?)', ['0', '5'], 'a,b,c,z'],
    ['c2 - code NOT IN (?)', given('0', '5'), ''],
    ['NOT c2 - code IN (?)', given('0', '5'), ''],
    ['c2 + code IN (?) AND grp = ?', [['0', '5'], 'g'], 'z'],
    ['grp = ? AND c2 + code IN (?, ?)', ['g', '0', '5'], 'z'],
    ['grp = ? OR c2 - 1 - code IN (?, ?)', ['x', '-1', '5'], 'a,b,c,z'],
    ['-code IN (?, ?)', ['0', '5'], 'z'],
    ['1 + code IN (?, ?)', ['1', '5'], 'z'],
    ['5 + ? IN (code, c2)', '-5', 'z'],
    ['c2 - code', given('0', '5'), 'a,b,c,z'],
    ['c2 - code NOT', dbCastIn(['0', '5'], 'decimal'), ''],
    ["grp = 'g' OR code", given(A, '5'), 'a,b,c,z'],
    ["grp = 'x' AND 1 = 2 OR code", dbCastIn(['0', '5'], 'decimal'), 'z'],
    ['(code IN (?)) = 1', given(A, '0'), 'a,z'],
    ['code NOT IN (?) = 0', given(A, '0'), 'a,z'],
    ['code IN (?) IS NOT TRUE', given(A, '0'), 'b,c'],
    ['CASE WHEN code IN (?) THEN 1 ELSE 0 END = 1', given(A, '0'), 'a,z'],
  ])('%s', async (text, value, named) => {
    expect(of(await Dec.find([[text, value]] as never))).toBe(named);
    await Base.transaction(() => Dec.delete([[text, value]] as never).then(() => {}));
    expect(await notes(DECS, '1 = 1')).toBe(['a', 'b', 'c', 'z'].filter((note) => !named.split(',').includes(note)).join(','));
  });

  it('reads || as the server does where it joins texts', async () => {
    await Base.transaction(async () => {
      const [{ mode }] = (await run('SELECT @@SESSION.sql_mode AS mode')).rows as { mode: string }[];
      await run("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',PIPES_AS_CONCAT')");
      try {
        expect(of(await Dec.find([["grp || code IN (?, ?)", ['g0', '5']]] as never))).toBe('z');
      } finally {
        await Base.execute('SET SESSION sql_mode = ?', [mode]);
      }
    });
  });

  it.each<[string, () => Conds]>([
    ['a column of the joined model', () => [[Other.amount, [A, C]]]],
    ['dbIn() on it', () => [[Other.amount, dbIn([A, C])]]],
    ['dbCastIn() on it', () => [[Other.amount, dbCastIn([A, C], 'char')]]],
    ['its name with its table', () => [[`${OTHERS}.amount`, [A, C]]]],
    ['its name with its table and IN (?)', () => [[`${OTHERS}.amount IN (?)`, [A, C]]]],
    ['its name alone', () => [['amount', [A, C]]]],
    ['a template string, which drops the table', () => [[`${Other.amount} IN (?)`, [A, C]]]],
    ['a ref of sql', () => [sql`${sql.ref(Other.amount)} IN (${[A, C]})`]],
    ['rows of one column', () => [[[Other.amount], [[A], [C]]]]],
  ])('a list on a joined table by %s', async (_what, conditions) => {
    expect(of(await Dec.find(conditions() as never, joined))).toBe('a,c');
    expect(of([(await Dec.findOne(conditions() as never, { ...joined, order: 'code DESC' }))!])).toBe('c');
  });

  it('takes the alias of a joined table', async () => {
    expect(of(await Dec.find([['o.amount IN (?)', [A, C]]], { select: `${DECS}.*`, join: `INNER JOIN ${OTHERS} AS o ON o.label = ${DECS}.note` }))).toBe('a,c');
  });

  it.each(['decimal', 'DECIMAL(20,0)', 'numeric', 'dec', 'fixed', 'number', 'bigint', 'unsigned', 'signed', 'int', 'text', 'char', 'uuid'])('compares with the type of the column what dbCastIn() names %s', async (type) => {
    expect(of(await Dec.find([[Dec.code, dbCastIn([A, C], type)]]))).toBe('a,c');
    expect(of(await Dec.find([['code', dbCastIn([A, C], type)]]))).toBe('a,c');
    expect(of(await Big.find([[Big.id, dbCastIn(given(A, 1), type)]]))).toBe('a,one');
  });

  it.each<[string, unknown, unknown, string]>([
    ['a text and a bigint', B, BigInt(B), 'b'],
    ['a bigint and a text', BigInt(B), B, 'b'],
    ['a text and a number', '0', 7, 'z'],
    ['a number and a text', 7, B, 'a,b'],
  ])('compares BETWEEN %s as numbers', async (_what, from, to, named) => {
    const outside = ['a', 'b', 'c', 'z'].filter((note) => !named.split(',').includes(note)).join(',');
    expect(of(await Dec.find([[`${Dec.code} BETWEEN ? AND ?`, [from, to]]]))).toBe(named);
    expect(of(await Dec.find([sql`${Dec.code} BETWEEN ${from as string} AND ${to as string}`]))).toBe(named);
    expect(of(await Dec.find([Object.entries(Dec.code.between(from as string, to as string))[0]]))).toBe(named);
    expect(of(await Dec.find([[`${Dec.code} NOT BETWEEN ? AND ?`, [from, to]]]))).toBe(outside);
  });

  const long = `${A}.${'0'.repeat(100)}1`;
  it.each<[string, unknown, typeof Wide | typeof Scaled, string]>([
    ["'1e-31', where a row holds 0", '1e-31', Scaled, ''],
    ["'1e36'", '1e36', Wide, 'e36'],
    ['the number 1e21', 1e21, Wide, 'e21'],
    ['the number 1e-7', 1e-7, Scaled, 't'],
    ['the number 1e-31', 1e-31, Scaled, ''],
    ['the number 1e100', 1e100, Wide, ''],
    ['66 digits', '9'.repeat(66), Wide, ''],
    ['100 digits', '9'.repeat(100), Wide, ''],
    ["'1e100'", '1e100', Wide, ''],
    ['65 digits and a fraction', `${NINES}.4`, Wide, ''],
    ['101 decimals', long, Wide, ''],
  ])('names the rows of %s only, wherever it is written', async (_what, value, model_, named) => {
    const M = model_ as typeof Wide;
    const [other, otherNote] = model_ === Wide ? [A, 'a'] : ['1', 'one'];
    const both = [named, otherNote].filter(Boolean).sort().join(',');
    // As the text of one value, MySQL takes a number that no DECIMAL holds for the one it rounds it to
    if (!['1e100', '9'.repeat(100), long].includes(value as string)) {
      expect(of(await M.find([[M.code, value as string]]))).toBe(named);
      expect(of(await M.find([[sql`${M.code} = ?`, value as string]]))).toBe(named);
      expect(of(await M.find([Object.entries(M.code.eq(value as string))[0]]))).toBe(named);
      expect(of(await M.find([[M.code, given(value)]]))).toBe(named);
      expect(of(await M.findById({ values: [[value]] }))).toBe(named);
    }
    expect(of(await M.find([[M.code, given(value, other)]]))).toBe(both);
    // MySQL takes a number beyond every DECIMAL for the largest of the column, among the keys of several columns
    if (Number(value) < 1e65 && value !== long) {
      expect(of(await M.find([[[M.code, M.grp], [[value, 'g'], [other, 'g']]]]))).toBe(both);
      expect(of(await M.find([[[M.code, M.grp], [[value, 'g']]]]))).toBe(named);
    }
    await Base.transaction(() => M.updateMany([[[M.code, value as string], [M.grp, 'u']], [[M.code, other], [M.grp, 'u']]], { keyColumns: M.code }).then(() => {}));
    expect(await notes(model_ === Wide ? WIDES : SCALED, "grp = 'u'")).toBe(both);
  });

  it.each<[string, unknown[], string]>([
    ['a number beyond the column in a list of texts', ['9223372036854775808', '0'], 'z'],
    ['a number beyond the column beside a number', ['9223372036854775808', 0], 'z'],
    ['1 and a fraction in a list of texts', [`1.${'0'.repeat(20)}1`, '0'], 'z'],
  ])('BIGINT: %s', async (_what, values, named) => {
    expect(of(await Big.find([[Big.id, given(...values)]]))).toBe(named);
  });

  it.each<[string, unknown[], boolean, string]>([
    ['up to 2^53 - 1', ['9007199254740991', '1', '0'], false, 'one,z'],
    ['up to 2^53 - 1, a number and NULL among them', ['-9007199254740991', '1', 0, 7n, null], false, 'one,z'],
    ['with 2^53 among them', ['9007199254740992', '1'], true, 'one'],
    ['with a fraction among them', ['1.5', '1'], true, 'one'],
  ])('BIGINT: the statement of the texts of integers %s', async (_what, values, both, named) => {
    let sent = '';
    const remove = DBModel.use(DBModel.createMiddleware({ execute: async function (next, text, params) { sent = text; return next(text, params); } }));
    try {
      expect(of(await Big.find([[Big.id, given(...values)]]))).toBe(named);
      expect(sent.includes('COERCIBILITY')).toBe(both);
      await Base.transaction(async () => {
        await Big.updateMany(values.filter((id) => id !== null).map((id) => [[Big.id, id as never], [Big.grp, 'u']]), { keyColumns: Big.id });
        expect(sent.includes('COERCIBILITY')).toBe(both);
      });
      expect(await notes(BIGS, "grp = 'u'")).toBe(named);
    } finally {
      remove();
    }
  });

  it.each(['pair', 'pairLimit'] as const)('the relation %s of a composite key reads the rows of its keys', async (relation) => {
    const [a, c] = await Parent.find([[Parent.note, ['a', 'c']]], { order: 'code' });
    expect(of([...(await a[relation]), ...(await c[relation])])).toBe('a,c');
  });
});

/** The keys that returning reads back: a BIGINT of 19 digits, which mysql2 gives as a rounded number. */
describe.skipIf(skipIntegrationTests).each(['decimal', 'bigint'] as const)('returning on a %s primary key of 19 digits, on mysql', (family) => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const [KEYS, COUNTED] = [`forms_key_${family}_${process.pid}`, `forms_counted_${family}_${process.pid}`];

  @model(KEYS)
  class KeyModel extends Base {
    @(family === 'decimal' ? column.decimal({ primaryKey: true }) : column.bigint({ primaryKey: true })) id?: string;
    @column() note?: string;
    @column.number() u?: number;
  }
  const Key = KeyModel.asModel();

  @model(COUNTED)
  class CountedModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column() note?: string;
  }
  const Counted = CountedModel.asModel();

  const run = (text: string) => Base.execute(text);
  const drop = async () => { for (const table of [KEYS, COUNTED]) await run(`DROP TABLE IF EXISTS ${table}`); };
  // What a JavaScript number makes of the keys is a row of its own
  beforeEach(() => Base.transaction(async () => {
    await drop();
    await run(`CREATE TABLE ${KEYS} (id ${family === 'decimal' ? 'DECIMAL(20,0)' : 'BIGINT'} PRIMARY KEY, note VARCHAR(10), u INT UNIQUE)`);
    await run(`INSERT INTO ${KEYS} VALUES (${A},'a',1),(${B},'b',2),(${C},'c',3),(1234567890123456768,'n768',4),(1234567890123456800,'n800',5)`);
    await run(`CREATE TABLE ${COUNTED} (id BIGINT PRIMARY KEY AUTO_INCREMENT, note VARCHAR(10)) AUTO_INCREMENT = ${A}`);
  }));
  afterAll(() => Base.transaction(drop));

  const left = async () => (await run(`SELECT note FROM ${KEYS} ORDER BY note`)).rows.map((row) => row.note).join(',');
  const keys = (result: { values: unknown[][] } | null) => result!.values.map(([key]) => String(key)).sort().join(',');
  const [x, y] = ['1234567890123456792', '1234567890123456793'];

  it('update writes the row of the condition, and gives its key', async () => {
    const result = await Base.transaction(() => Key.update([[Key.note, 'a']], [[Key.note, 'x']], { returning: true }));
    expect(await left()).toBe('b,c,n768,n800,x');
    expect(keys(result)).toBe(A);
    expect((await Key.findById(result!)).map((row) => row.note)).toEqual(['x']);
  });

  it('delete removes the row of the condition, and gives its key', async () => {
    const result = await Base.transaction(() => Key.delete([[Key.note, ['a', 'c']]], { returning: true }));
    expect(await left()).toBe('b,n768,n800');
    expect(keys(result)).toBe(`${A},${C}`);
  });

  it('create and createMany give the keys they wrote', async () => {
    const one = await Base.transaction(() => Key.create([[Key.id, '1234567890123456794'], [Key.u, 9]], { returning: true }));
    expect(keys(one)).toBe('1234567890123456794');
    const many = await Base.transaction(() => Key.createMany([[[Key.id, x], [Key.u, 10]], [[Key.id, y], [Key.u, 11]]], { returning: true }));
    expect(keys(many)).toBe(`${x},${y}`);
  });

  it('an upsert gives the keys of the rows it wrote', async () => {
    const other = await Base.transaction(() => Key.createMany([[[Key.id, '5'], [Key.u, 1]], [[Key.id, '6'], [Key.u, 3]]], { onConflict: Key.u, onConflictUpdate: [Key.u], returning: true }));
    expect(keys(other)).toBe(`${A},${C}`);
    const same = await Base.transaction(() => Key.createMany([[[Key.id, A], [Key.u, 1]], [[Key.id, C], [Key.u, 3]]], { onConflict: Key.id, onConflictUpdate: [Key.u], returning: true }));
    expect(keys(same)).toBe(`${A},${C}`);
  });

  it('updateMany writes the rows of its keys, and gives them', async () => {
    const result = await Base.transaction(() => Key.updateMany([[[Key.id, A], [Key.note, 'x']], [[Key.id, C], [Key.note, 'y']]], { keyColumns: Key.id, returning: true }));
    expect(await left()).toBe('b,n768,n800,x,y');
    expect(keys(result)).toBe(`${A},${C}`);
  });

  it('gives the keys that AUTO_INCREMENT numbered above 2^53, and no other', async () => {
    await Base.transaction(() => run(`INSERT INTO ${COUNTED} (note) VALUES ('before')`));
    const result = await Base.transaction(() => Counted.createMany([[[Counted.note, 'p']], [[Counted.note, 'q']]], { returning: true }));
    await Base.transaction(() => run(`INSERT INTO ${COUNTED} (note) VALUES ('after')`));
    expect(keys(result)).toBe(`${B},${C}`);
  });
});
