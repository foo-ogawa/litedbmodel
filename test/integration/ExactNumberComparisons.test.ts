/**
 * Texts that are compared with a DECIMAL or BIGINT column, in a list, a list of rows or the keys of rows: they name the
 * rows that hold exactly those numbers, and no neighbour of them, which MySQL takes for the same as DOUBLEs.
 * Every table holds neighbouring numbers. Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { format } from 'mysql2';
import { DBModel, model, column, hasMany, belongsTo, sql, dbCastIn, dbIn, parentRef } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

/** The statements that were sent, and the rows each gave. */
const sent: { sql: string; params: unknown[]; rows: Record<string, unknown>[] }[] = [];
const Record_ = DBModel.createMiddleware({
  execute: async function (next, sql, params) {
    const result = await next(sql, params);
    sent.push({ sql, params: params ?? [], rows: result.rows as Record<string, unknown>[] });
    return result;
  },
});

/** Neighbours: a DOUBLE holds some 15 digits, so it holds A, B and C as one number. */
const [A, B, C, D] = ['1234567890123456789', '1234567890123456790', '1234567890123456791', '7'];

const WAYS = [['mysql', true], ['mysql', false], ['postgres', true], ['postgres', false]] as const;

describe.skipIf(skipIntegrationTests).each(WAYS)('exact numbers on %s, with an index: %s', (kind, indexed) => {
  let remove = (): void => {};
  beforeAll(() => { remove = DBModel.use(Record_); });
  afterAll(() => remove());

  const Base = DBModel.createDBBase(kind === 'postgres' ? pgConfig : mysqlConfig);
  const suffix = `${process.pid}_${indexed ? 'i' : 'n'}`;
  const [DECS, REFS, BIGS, PAIRS, KIDS, LINKS, NAMES] = ['exact_dec', 'exact_ref', 'exact_big', 'exact_pair', 'exact_kid', 'exact_link', 'exact_name'].map((name) => `${name}_${suffix}`);

  @model(DECS)
  class DecModel extends Base {
    @column.decimal({ primaryKey: true }) code?: string;
    @column() grp?: string;
    @column() note?: string;
    @column.number() seen?: number;

    @hasMany(() => [Dec.code, Kid.dec_code]) declare kids: Promise<KidModel[]>;
    @hasMany(() => [Dec.code, Kid.dec_code], { limit: 5, order: () => Kid.id.asc() }) declare firstKids: Promise<KidModel[]>;
    @hasMany(() => [Dec.code, Kid.dec_code], { where: () => [[`${Kid.price} IN (?)`, [A, C]]] }) declare pricedKids: Promise<KidModel[]>;
    @hasMany(() => [[Dec.grp, Kid.grp], [Dec.code, Kid.dec_code]]) declare pairKids: Promise<KidModel[]>;
    @hasMany(() => [[Dec.grp, Kid.grp], [Dec.code, Kid.dec_code]], { limit: 5, order: () => Kid.id.asc() }) declare firstPairKids: Promise<KidModel[]>;
  }
  const Dec = DecModel.asModel();

  @model(KIDS)
  class KidModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column() grp?: string;
    @column.decimal() dec_code?: string;
    @column.decimal() price?: string;

    @belongsTo(() => [Kid.dec_code, Dec.code]) declare dec: Promise<DecModel | null>;
    @belongsTo(() => [[Kid.grp, Dec.grp], [Kid.dec_code, Dec.code]]) declare pairDec: Promise<DecModel | null>;
  }
  const Kid = KidModel.asModel();

  @model(DECS, { filter: () => [[`${Dec.code} IN (?)`, [A, C]]] })
  class FilteredModel extends Base {
    @column.decimal({ primaryKey: true }) code?: string;
    @column() note?: string;
    @column.number() seen?: number;
  }
  const Filtered = FilteredModel.asModel();

  @model(REFS)
  class RefModel extends Base {
    @column.decimal() code?: string;
  }
  const Ref = RefModel.asModel();

  @model(BIGS)
  class BigModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column() grp?: string;
    @column() note?: string;
    @column.number() seen?: number;
  }
  const Big = BigModel.asModel();

  /** Holds the number of a BIGINT key as a text. */
  @model(LINKS)
  class LinkModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column() grp?: string;
    @column() ref?: string;

    @belongsTo(() => [[Link.grp, Big.grp], [Link.ref, Big.id]]) declare big: Promise<BigModel | null>;
    @hasMany(() => [[Link.grp, Big.grp], [Link.ref, Big.id]]) declare bigs: Promise<BigModel[]>;
    @hasMany(() => [[Link.grp, Big.grp], [Link.ref, Big.id]], { limit: 5 }) declare firstBigs: Promise<BigModel[]>;
  }
  const Link = LinkModel.asModel();

  /** A column of texts with the name of a DECIMAL one. */
  @model(NAMES)
  class NameModel extends Base {
    @column() code?: string;
    @column() label?: string;
  }
  const Name = NameModel.asModel();

  @model(PAIRS)
  class PairModel extends Base {
    @column.bigint({ primaryKey: true }) hall?: bigint;
    @column.decimal({ primaryKey: true }) code?: string;
    @column() note?: string;
    @column.number() seen?: number;
  }
  const Pair = PairModel.asModel();

  const run = (text: string) => Base.execute(text);
  const key = (columns: string) => (indexed ? `, PRIMARY KEY (${columns})` : '');
  const tables = [DECS, REFS, BIGS, PAIRS, KIDS, LINKS, NAMES];
  const drop = async () => { for (const table of tables) await run(`DROP TABLE IF EXISTS ${table}`); };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await run(`CREATE TABLE ${DECS} (code DECIMAL(20,0) NOT NULL, grp VARCHAR(5), note VARCHAR(20), seen INT${key('code')})`);
    await run(`CREATE TABLE ${REFS} (code DECIMAL(20,0) NOT NULL${key('code')})`);
    await run(`CREATE TABLE ${BIGS} (id BIGINT NOT NULL, grp VARCHAR(5), note VARCHAR(20), seen INT${key('id')})`);
    await run(`CREATE TABLE ${LINKS} (id INT NOT NULL, grp VARCHAR(5), ref VARCHAR(40)${key('id')})`);
    await run(`CREATE TABLE ${NAMES} (code VARCHAR(40), label VARCHAR(20))`);
    await run(`CREATE TABLE ${PAIRS} (hall BIGINT NOT NULL, code DECIMAL(20,0) NOT NULL, note VARCHAR(20), seen INT${key('hall, code')})`);
    await run(`CREATE TABLE ${KIDS} (id INT NOT NULL, grp VARCHAR(5), dec_code DECIMAL(20,0), price DECIMAL(20,0)${key('id')})`);
    if (indexed) await run(`CREATE INDEX ${KIDS}_dec ON ${KIDS} (grp, dec_code)`);
  }));
  const rows = `('${A}', 'g', 'a', 0), ('${B}', 'g', 'b', 0), ('${C}', 'g', 'c', 0), ('${D}', 'g', 'd', 0)`;
  const reset = () => Base.transaction(async () => {
    for (const table of tables) await run(`DELETE FROM ${table}`);
    await run(`INSERT INTO ${DECS} VALUES ${rows}`);
    await run(`INSERT INTO ${REFS} VALUES ('${A}'), ('${B}'), ('${C}'), ('${D}')`);
    await run(`INSERT INTO ${BIGS} VALUES (${A}, 'g', 'a', 0), (${B}, 'g', 'b', 0), (${C}, 'g', 'c', 0), (${D}, 'g', 'd', 0)`);
    await run(`INSERT INTO ${LINKS} VALUES (1, 'g', '${A}')`);
    await run(`INSERT INTO ${NAMES} VALUES ('7', 'a'), ('007', 'c')`);
    await run(`INSERT INTO ${PAIRS} VALUES (${A}, '${A}', 'aa', 0), (${A}, '${B}', 'ab', 0), (${B}, '${A}', 'ba', 0), (${B}, '${B}', 'bb', 0), (${C}, '${C}', 'cc', 0)`);
    await run(`INSERT INTO ${KIDS} VALUES (1, 'g', '${A}', '${A}'), (2, 'g', '${B}', '${B}'), (3, 'g', '${C}', '${C}'), (4, 'g', '${A}', '${B}')`);
  });
  beforeEach(async () => { await reset(); sent.length = 0; });
  afterAll(() => Base.transaction(drop));

  /** The notes of the rows of `table` that `where` names. */
  const notes = async (table: string, where = '1 = 1') => (await run(`SELECT note FROM ${table} WHERE ${where} ORDER BY note`)).rows.map((row) => String(row.note));
  const of = (found: readonly { note?: string }[]) => found.map((row) => row.note).sort();
  const codes: Record<string, string> = { a: A, b: B, c: C, d: D };
  /** The types of `sql` take the values of the column only. */
  const texts = (...values: unknown[]) => values as string[];
  const entry = (cond: object) => Object.entries(cond)[0] as [string, unknown];

  const conditions: [string, () => unknown, string[]][] = [
    ['the list of a column', () => [[Dec.code, [A, C]]], ['a', 'c']],
    ['dbIn()', () => [[Dec.code, dbIn([A, C])]], ['a', 'c']],
    ['dbIn() for the name of a column', () => [['code', dbIn([A, C])]], ['a', 'c']],
    ['dbCastIn()', () => [[Dec.code, dbCastIn([A, C], 'numeric')]], ['a', 'c']],
    ['in()', () => [entry(Dec.code.in([A, C]))], ['a', 'c']],
    ['notIn()', () => [entry(Dec.code.notIn([A, C]))], ['b', 'd']],
    ['the name of a column', () => [['code', [A, C]]], ['a', 'c']],
    ['the name of a column in another case', () => [['CODE', [A, C]]], ['a', 'c']],
    ['the name of a column with its table', () => [[`${DECS}.code`, [A, C]]], ['a', 'c']],
    ['IN (?) written as a string', () => [[`${Dec.code} IN (?)`, [A, C]]], ['a', 'c']],
    ['NOT IN (?) written as a string', () => [[`${Dec.code} NOT IN (?)`, [A, C]]], ['b', 'd']],
    ['IN (?, ?) written as a string', () => [[`${Dec.code} IN (?, ?)`, [A, C]]], ['a', 'c']],
    ['IN (?) of sql', () => [[sql`${Dec.code} IN (?)`, [A, C]]], ['a', 'c']],
    ['NOT IN (?) of sql', () => [[sql`${Dec.code} NOT IN (?)`, [A, C]]], ['b', 'd']],
    ['a column of sql with a list', () => [[sql`${Dec.code}`, [A, C]]], ['a', 'c']],
    ['a list in the sql of IN', () => [sql`${Dec.code} IN (${[A, C]})`], ['a', 'c']],
    ['a list in the sql of NOT IN', () => [sql`${Dec.code} NOT IN (${[A, C]})`], ['b', 'd']],
    ['values in the sql of IN', () => [sql`${Dec.code} IN (${A}, ${C})`], ['a', 'c']],
    ['a column with its table in sql', () => [sql`${sql.ref(Dec.code)} IN (${[A, C]})`], ['a', 'c']],
    ['a number among texts', () => [[Dec.code, texts(A, 7)]], ['a', 'd']],
    ['or()', () => [Dec.or([[Dec.code, [A, C]]], [[Dec.note, 'none']])], ['a', 'c']],
    ['inSubquery()', () => [Dec.inSubquery([Dec.code, Ref.code], [[Ref.code, [A, C]]])], ['a', 'c']],
    ['notInSubquery()', () => [Dec.notInSubquery([Dec.code, Ref.code], [[Ref.code, [A, C]]])], ['b', 'd']],
    ['exists()', () => [Dec.exists([[Ref.code, parentRef(Dec.code)], [Ref.code, [A, C]]])], ['a', 'c']],
    ['notExists()', () => [Dec.notExists([[Ref.code, parentRef(Dec.code)], [Ref.code, [A, C]]])], ['b', 'd']],
    ['dbIn() in exists()', () => [Dec.exists([[Ref.code, parentRef(Dec.code)], [Ref.code, dbIn([A, C])]])], ['a', 'c']],
    ['a composite key', () => [[[Dec.code, Dec.grp], [[A, 'g'], [C, 'g']]]], ['a', 'c']],
  ];
  // PostgreSQL takes no list among the values of several `?`
  if (kind === 'mysql') conditions.push(['a list among the values of several ?', () => [[`${Dec.grp} = ? AND ${Dec.code} IN (?)`, ['g', [A, C]]]], ['a', 'c']]);

  it.each(conditions)('%s: the rows found, counted, changed and deleted', async (_what, make, named) => {
    const given = () => make() as never;
    const rest = ['a', 'b', 'c', 'd'].filter((note) => !named.includes(note));
    expect(of(await Dec.find(given()))).toEqual(named);
    expect(await Dec.count(given())).toBe(named.length);
    expect((await Dec.findOne(given(), { order: 'code DESC' }))?.note).toBe(named[named.length - 1] === 'd' ? named[named.length - 2] : named[named.length - 1]);

    await Base.transaction(() => Dec.update(given(), [[Dec.seen, 1]]));
    expect(await notes(DECS, 'seen = 1')).toEqual(named);
    // On MySQL, returning takes no condition on a column of a declared type of numbers
    const byNote = () => [[Dec.note, named]] as never;
    const updated = await Base.transaction(() => Dec.update(kind === 'mysql' ? byNote() : given(), [[Dec.seen, 2]], { returning: true }));
    expect(await notes(DECS, 'seen = 2')).toEqual(named);
    expect(updated!.values.map(([code]) => String(code)).sort()).toEqual(named.map((note) => codes[note]).sort());

    await Base.transaction(() => Dec.delete(given()));
    expect(await notes(DECS)).toEqual(rest);
    await reset();
    const deleted = await Base.transaction(() => Dec.delete(kind === 'mysql' ? byNote() : given(), { returning: true }));
    expect(await notes(DECS)).toEqual(rest);
    expect(deleted!.values.map(([code]) => String(code)).sort()).toEqual(named.map((note) => codes[note]).sort());
  });

  // A list of texts alone is compared with a BIGINT exactly; one that holds anything else, and one row, are not
  const mixed = () => texts(A, 7);
  const bigConditions: [string, () => unknown, string[]][] = [
    ['a list of a text and a number', () => [[Big.id, mixed()]], ['a', 'd']],
    ['a list of a text and a bigint', () => [[Big.id, texts(A, BigInt(C))]], ['a', 'c']],
    ['a list of a text and null', () => [[Big.id, texts(A, null)]], ['a']],
    ['dbIn()', () => [[Big.id, dbIn(mixed())]], ['a', 'd']],
    ['dbCastIn()', () => [[Big.id, dbCastIn(mixed(), 'bigint')]], ['a', 'd']],
    ['in()', () => [entry(Big.id.in(mixed() as unknown as bigint[]))], ['a', 'd']],
    ['notIn()', () => [entry(Big.id.notIn(mixed() as unknown as bigint[]))], ['b', 'c']],
    ['the name of a column', () => [['id', mixed()]], ['a', 'd']],
    ['IN (?) written as a string', () => [[`${Big.id} IN (?)`, mixed()]], ['a', 'd']],
    ['NOT IN (?) written as a string', () => [[`${Big.id} NOT IN (?)`, mixed()]], ['b', 'c']],
    ['IN (?, ?) of sql', () => [[sql`${Big.id} IN (?, ?)`, mixed()]], ['a', 'd']],
    ['a list in the sql of IN', () => [sql`${Big.id} IN (${mixed()})`], ['a', 'd']],
    ['inSubquery()', () => [Big.inSubquery([Big.id, Pair.hall], [[Pair.hall, mixed()]])], ['a']],
    ['one row of a composite key', () => [[[Big.id, Big.grp], [[texts(A)[0], 'g']]]], ['a']],
    ['two rows of a composite key', () => [[[Big.id, Big.grp], [[texts(A)[0], 'g'], [texts(C)[0], 'g']]]], ['a', 'c']],
  ];

  // The keys that returning re-reads are those the database gives, so returning is left to the tests of DECIMAL
  it.each(bigConditions)('BIGINT, %s: the rows found, counted, changed and deleted', async (_what, make, named) => {
    const given = () => make() as never;
    expect(of(await Big.find(given()))).toEqual(named);
    expect(await Big.count(given())).toBe(named.length);
    await Base.transaction(() => Big.update(given(), [[Big.seen, 1]]));
    expect(await notes(BIGS, 'seen = 1')).toEqual(named);
    await Base.transaction(() => Big.delete(given()));
    expect(await notes(BIGS)).toEqual(['a', 'b', 'c', 'd'].filter((note) => !named.includes(note)));
  });

  it('findById() reads the rows of BIGINT keys given as texts and numbers', async () => {
    expect(of(await Big.findById({ values: mixed().map((id) => [id]) }))).toEqual(['a', 'd']);
  });

  // mysql2 gives a BIGINT of this size as a rounded number, so the row is read here, not matched with its key
  it.each(['big', 'bigs', 'firstBigs'] as const)('the relation %s reads the row of one composite key held as a text', async (relation) => {
    const [link] = await Link.find([[Link.id, 1]]);
    sent.length = 0;
    const found = await link[relation];
    expect(rowsRead(BIGS).map((rows) => rows.map((row) => row.note))).toEqual([['a']]);
    if (kind === 'postgres') expect([found].flat().map((row) => row?.note)).toEqual(['a']);
  });

  it('a list in the filter of a model: the rows found, changed and deleted', async () => {
    expect(of(await Filtered.find([]))).toEqual(['a', 'c']);
    await Base.transaction(() => Filtered.update([[`seen = ?`, 0]], [[Filtered.seen, 1]]));
    expect(await notes(DECS, 'seen = 1')).toEqual(['a', 'c']);
    await Base.transaction(() => Filtered.delete([[`seen = ?`, 1]]));
    expect(await notes(DECS)).toEqual(['b', 'd']);
  });

  it('findById() reads the rows of the keys', async () => {
    expect(of(await Dec.findById({ values: [[A], [C]] }))).toEqual(['a', 'c']);
    expect(of(await Dec.findById({ values: [[A]] }))).toEqual(['a']);
    expect(of(await Big.findById({ values: texts(A, C).map((id) => [id]) }))).toEqual(['a', 'c']);
    expect(of(await Pair.findById({ values: [[A, A]] }))).toEqual(['aa']);
    expect(of(await Pair.findById({ values: [[A, A], [B, B]] }))).toEqual(['aa', 'bb']);
  });

  it.each([false, true])('updateMany writes the rows of its keys, returning: %s', async (returning) => {
    const written = async (table: string) => (await run(`SELECT note, seen FROM ${table} WHERE seen <> 0 ORDER BY note`)).rows.map((row) => `${row.note} ${row.seen}`);
    const many = await Base.transaction(() => Dec.updateMany([[[Dec.code, A], [Dec.seen, 1]], [[Dec.code, C], [Dec.seen, 3]]], { keyColumns: Dec.code, returning }));
    expect(await written(DECS)).toEqual(['a 1', 'c 3']);
    if (returning) expect(many!.values.map(([code]) => code).sort()).toEqual([A, C]);

    await reset();
    const one = await Base.transaction(() => Dec.updateMany([[[Dec.code, B], [Dec.seen, 2]]], { keyColumns: Dec.code, returning }));
    expect(await written(DECS)).toEqual(['b 2']);
    if (returning) expect(one!.values).toEqual([[B]]);

    const [a, b, c] = texts(A, B, C) as unknown as bigint[];
    const bigs = await Base.transaction(() => Big.updateMany([[[Big.id, a], [Big.seen, 1]], [[Big.id, c], [Big.seen, 3]]], { keyColumns: Big.id, returning }));
    expect(await written(BIGS)).toEqual(['a 1', 'c 3']);
    if (returning) expect(bigs!.values).toHaveLength(2);
    await reset();
    const big = await Base.transaction(() => Big.updateMany([[[Big.id, b], [Big.seen, 2]]], { keyColumns: Big.id, returning }));
    expect(await written(BIGS)).toEqual(['b 2']);
    if (returning) expect(big!.values).toHaveLength(1);

    const pairs = await Base.transaction(() => Pair.updateMany([[[Pair.hall, a], [Pair.code, B], [Pair.seen, 1]], [[Pair.hall, b], [Pair.code, A], [Pair.seen, 2]]], { keyColumns: [Pair.hall, Pair.code], returning }));
    expect(await written(PAIRS)).toEqual(['ab 1', 'ba 2']);
    if (returning) expect(pairs!.values).toHaveLength(2);
    await reset();
    // A column of the key that is a number beside one that is a text
    await Base.transaction(() => Pair.updateMany([[[Pair.hall, BigInt(C)], [Pair.code, C], [Pair.seen, 3]], [[Pair.hall, a], [Pair.code, A], [Pair.seen, 1]]], { keyColumns: [Pair.hall, Pair.code], returning }));
    expect(await written(PAIRS)).toEqual(['aa 1', 'cc 3']);
  });

  it('createMany with returning gives the rows it wrote, not their neighbours', async () => {
    const [x, y] = ['1234567890123456792', '1234567890123456793'];
    const result = await Base.transaction(() => Dec.createMany([[[Dec.code, x]], [[Dec.code, y]]], { returning: true }));
    expect(result!.values.map(([code]) => code).sort()).toEqual([x, y]);
  });

  it.runIf(indexed)('the re-read of an upsert gives the rows of its keys', async () => {
    const result = await Base.transaction(() => Dec.createMany(
      [[[Dec.code, A], [Dec.seen, 1]], [[Dec.code, C], [Dec.seen, 1]]],
      { onConflict: Dec.code, onConflictUpdate: [Dec.seen], returning: true },
    ));
    expect(result!.values.map(([code]) => code).sort()).toEqual([A, C]);
    const pairs = await Base.transaction(() => Pair.createMany(
      [[[Pair.hall, BigInt(A)], [Pair.code, A], [Pair.seen, 1]], [[Pair.hall, BigInt(B)], [Pair.code, B], [Pair.seen, 1]]],
      { onConflict: [Pair.hall, Pair.code], onConflictUpdate: [Pair.seen], returning: true },
    ));
    expect(pairs!.values).toHaveLength(2);
  });

  /** The rows that the statements on `table` gave. */
  const rowsRead = (table: string) => sent.filter((one) => one.sql.includes(`FROM ${table}`)).map((one) => one.rows);
  const read = (table: string) => rowsRead(table).map((found) => found.length);
  const ids = (kids: KidModel[]) => kids.map((kid) => kid.id).sort();

  it.each([
    ['kids', [[1, 4], [3]], 3],
    ['firstKids', [[1, 4], [3]], 3],
    ['pricedKids', [[1], [3]], 2],
    ['pairKids', [[1, 4], [3]], 3],
    ['firstPairKids', [[1, 4], [3]], 3],
  ] as const)('the relation %s reads the rows of its keys only', async (relation, kids, count) => {
    const decs = await Dec.find([[Dec.note, ['a', 'c']]], { order: 'code' });
    sent.length = 0;
    expect([ids(await decs[0][relation]), ids(await decs[1][relation])]).toEqual(kids);
    expect(read(KIDS)).toEqual([count]);
  });

  it.each(['dec', 'pairDec'] as const)('the relation %s to one row reads the rows of its keys only', async (relation) => {
    const kids = await Kid.find([[Kid.id, [1, 3]]], { order: 'id' });
    sent.length = 0;
    expect([(await kids[0][relation])?.note, (await kids[1][relation])?.note]).toEqual(['a', 'c']);
    expect(read(DECS)).toEqual([2]);
  });

  it('takes the type of the column that the table of a name gives', async () => {
    const join = `JOIN ${NAMES} ON ${NAMES}.label = ${DECS}.note`;
    const found = await Dec.find([sql`${sql.ref(Dec.code)} IN (${[A, C]}) AND ${sql.ref(Name.code)} IN (${['007', 'none']})`], { select: `${DECS}.*`, join });
    expect(of(found)).toEqual(['c']);
  });

  it('compares what is no list on a DECIMAL column, and a list on another column, as before', async () => {
    await Dec.find([[Dec.code, A]]);
    await Dec.find([[Dec.code, [A]]]);
    await Dec.find([[Dec.note, ['a', 'c']]]);
    await Dec.find([[Dec.code, [7, 8] as never]]);
    await Dec.find([[`${Dec.code} BETWEEN ? AND ?`, [A, C]]]);
    await Big.find([[[Big.id, Big.grp], [[BigInt(A), 'g']]]]);
    // Each value is sent as it was given
    for (const { params } of sent) for (const param of params) expect(typeof param, String(param)).not.toBe('object');
    expect(sent).toHaveLength(6);
  });

  const shapeTables = [0, 1, 2, 3].map((set) => `exact_shape${set}_${suffix}`);
  afterAll(() => Base.transaction(async () => { for (const table of shapeTables) await run(`DROP TABLE IF EXISTS ${table}`); }));

  it('compares numbers with a fraction, a sign, or more digits than 35', async () => {
    const long = '1234567890'.repeat(4);
    const sets = [
      ['DECIMAL(30,10)', ['12345678901234567890.0000000001', '12345678901234567890.0000000002', '12345678901234567890.0000000003']],
      ['DECIMAL(30,10)', ['-12345678901234567890.0000000001', '-12345678901234567890.0000000002', '-12345678901234567890.0000000003']],
      ['DECIMAL(65,0)', [`${long}1`, `${long}2`, `${long}3`]],
      ['DECIMAL(65,10)', [`${long}.0000000001`, `${long}.0000000002`, `${long}.0000000003`]],
    ] as const;
    for (const [set, [type, [x, y, z]]] of sets.entries()) {
      // A table of its own for each: PostgreSQL keeps the plan of a statement, with the types of its table
      const table = shapeTables[set];
      @model(table)
      class ShapeModel extends Base {
        @column.decimal({ primaryKey: true }) code?: string;
        @column.number() seen?: number;
      }
      const Shape = ShapeModel.asModel();
      await Base.transaction(async () => {
        await run(`DROP TABLE IF EXISTS ${table}`);
        await run(`CREATE TABLE ${table} (code ${type} NOT NULL, seen INT${key('code')})`);
        await run(`INSERT INTO ${table} VALUES ('${x}', 0), ('${y}', 0), ('${z}', 0)`);
      });
      expect((await Shape.find([[Shape.code, [x, z]]], { order: 'code' })).map((row) => row.code), type).toEqual([x, z].sort((p, q) => (p.startsWith('-') ? q.localeCompare(p) : p.localeCompare(q))));
      await Base.transaction(() => Shape.updateMany([[[Shape.code, y], [Shape.seen, 1]]], { keyColumns: Shape.code }));
      expect((await run(`SELECT code FROM ${table} WHERE seen = 1`)).rows.map((row) => String(row.code)), type).toEqual([y]);
      await Base.transaction(() => Shape.delete([[Shape.code, [x, z]]]));
      expect((await run(`SELECT code FROM ${table}`)).rows.map((row) => String(row.code)), type).toEqual([y]);
    }
  });

  it.runIf(kind === 'mysql' && indexed)('reads and writes them by the index', async () => {
    // Enough other rows that the index is the way to a few of them
    const others = Array.from({ length: 3000 }, (_, i) => String(1000000 + i));
    await Base.transaction(async () => {
      await run(`INSERT INTO ${DECS} VALUES ${others.map((n) => `(${n}, 'o', 'o', 0)`).join(', ')}`);
      await run(`INSERT INTO ${BIGS} VALUES ${others.map((n) => `(${n}, 'o', 'o', 0)`).join(', ')}`);
      await run(`INSERT INTO ${PAIRS} VALUES ${others.map((n) => `(${n}, ${n}, 'o', 0)`).join(', ')}`);
    });
    for (const table of [DECS, BIGS, PAIRS]) await run(`ANALYZE TABLE ${table}`);
    sent.length = 0;

    await Dec.find([[Dec.code, [A, C]]]);
    await Dec.findById({ values: [[A], [C]] });
    await Pair.findById({ values: [[A, A], [B, B]] });
    await Pair.find([[[Pair.hall, Pair.code], [[A, A], [B, B]]]]);
    await Base.transaction(async () => {
      await Dec.update([[Dec.code, [A, C]]], [[Dec.seen, 1]]);
      await Dec.delete([[Dec.code, [A, C]]]);
      await Dec.updateMany([[[Dec.code, B], [Dec.seen, 2]], [[Dec.code, D], [Dec.seen, 4]]], { keyColumns: Dec.code, returning: true });
      await Big.updateMany([[[Big.id, A as never], [Big.seen, 2]], [[Big.id, C as never], [Big.seen, 4]]], { keyColumns: Big.id, returning: true });
      await Pair.updateMany([[[Pair.hall, A as never], [Pair.code, A], [Pair.seen, 2]], [[Pair.hall, B as never], [Pair.code, B], [Pair.seen, 4]]], { keyColumns: [Pair.hall, Pair.code], returning: true });
    });

    const statements = sent.filter((one) => /exact_(dec|big|pair)_/.test(one.sql));
    expect(statements.length).toBeGreaterThanOrEqual(12);
    for (const { sql, params } of statements) {
      const plan = (await Base.execute(`EXPLAIN ${sql}`, params)).rows as { table: string | null; type: string; key: string | null; rows: unknown }[];
      // The table itself, not the rows of VALUES that are joined with it
      const reads = plan.filter((row) => row.table !== null && !row.table.startsWith('<') && row.table !== 'v');
      expect(reads.length, sql).toBeGreaterThan(0);
      for (const row of reads) {
        expect(row.key, `${sql}\n${JSON.stringify(plan)}`).toBe('PRIMARY');
        expect(['range', 'eq_ref', 'ref', 'const'], `${sql}\n${JSON.stringify(plan)}`).toContain(row.type);
        expect(Number(row.rows), sql).toBeLessThan(10);
      }
    }
  });
});

/** MySQL, with the statement as mysql2 writes it: what of a value is written without quotes, and the numbers at the limits. */
describe.skipIf(skipIntegrationTests)('the numerals that are written without quotes on mysql', () => {
  let remove = (): void => {};
  /** What a middleware of an application does to the parameters before they reach the driver. */
  let change = (params: unknown[]): unknown[] => params;
  const Change = DBModel.createMiddleware({ execute: async function (next, sql, params) { return next(sql, change(params ?? [])); } });
  beforeAll(() => {
    const removeRecord = DBModel.use(Record_);
    const removeChange = DBModel.use(Change);
    remove = () => { removeRecord(); removeChange(); };
  });
  afterAll(() => remove());

  const Base = DBModel.createDBBase(mysqlConfig);
  const [ROWS, UNSIGNED, SCALED, WIDE] = ['numeral_rows', 'numeral_unsigned', 'numeral_scaled', 'numeral_wide'].map((name) => `${name}_${process.pid}`);

  @model(ROWS)
  class RowModel extends Base {
    @column.decimal({ primaryKey: true }) code?: string;
    @column() note?: string;
    @column.number() seen?: number;
  }
  const Row = RowModel.asModel();

  @model(UNSIGNED)
  class UnsignedModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column() note?: string;
    @column.number() seen?: number;
  }
  const Unsigned = UnsignedModel.asModel();

  @model(SCALED)
  class ScaledModel extends Base {
    @column.decimal({ primaryKey: true }) code?: string;
    @column() note?: string;
    @column.number() seen?: number;
  }
  const Scaled = ScaledModel.asModel();

  @model(WIDE)
  class WideModel extends Base {
    @column.decimal({ primaryKey: true }) code?: string;
    @column() note?: string;
    @column.number() seen?: number;
  }
  const Wide = WideModel.asModel();

  const run = (text: string) => Base.execute(text);
  const tables = [ROWS, UNSIGNED, SCALED, WIDE];
  const drop = async () => { for (const table of tables) await run(`DROP TABLE IF EXISTS ${table}`); };
  const wide = (last: number) => `1${'0'.repeat(38)}${last}`;
  const unsigned = { zero: '0', half: '9223372036854775808', next: '18446744073709551614', max: '18446744073709551615', seven: '7' };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await run(`CREATE TABLE ${ROWS} (code DECIMAL(20,0) PRIMARY KEY, note VARCHAR(10), seen INT)`);
    await run(`CREATE TABLE ${UNSIGNED} (id BIGINT UNSIGNED, note VARCHAR(10), seen INT)`);
    await run(`CREATE TABLE ${SCALED} (code DECIMAL(30,10), note VARCHAR(10), seen INT)`);
    await run(`CREATE TABLE ${WIDE} (code DECIMAL(65,0), note VARCHAR(10), seen INT)`);
  }));
  beforeEach(async () => {
    change = (params) => params;
    await Base.transaction(async () => {
      for (const table of tables) await run(`DELETE FROM ${table}`);
      await run(`INSERT INTO ${ROWS} VALUES ('${A}', 'a', 0), ('${B}', 'b', 0), ('${C}', 'c', 0), ('0', 'zero', 0), ('1', 'one', 0)`);
      await run(`INSERT INTO ${UNSIGNED} VALUES ${Object.entries(unsigned).map(([note, id]) => `(${id}, '${note}', 0)`).join(', ')}`);
      await run(`INSERT INTO ${SCALED} VALUES ('${A}', 'a', 0), ('${B}', 'b', 0), ('0.0000001', 'tiny', 0), ('1', 'one', 0)`);
      await run(`INSERT INTO ${WIDE} VALUES ('${wide(0)}', 'w0', 0), ('${wide(1)}', 'w1', 0), ('${wide(2)}', 'w2', 0), ('7', 'seven', 0)`);
    });
    sent.length = 0;
  });
  afterAll(() => Base.transaction(drop));

  const notes = async (table: string, where = '1 = 1') => (await run(`SELECT note FROM ${table} WHERE ${where} ORDER BY note`)).rows.map((row) => String(row.note));
  const of = (found: readonly { note?: string }[]) => found.map((row) => row.note).sort();
  /** The last statement that read `ROWS`, as mysql2 writes it. */
  const written = () => {
    const last = sent.filter((one) => one.sql.includes(`FROM ${ROWS}`)).at(-1)!;
    return format(last.sql, last.params as never);
  };
  /** `text` without what its quoted literals hold. */
  const outsideQuotes = (text: string) => text.replace(/'(?:[^'\\]|\\[\s\S]|'')*'/g, "''");

  it('writes a numeral without quotes beside the list of texts, and the parameters read as the texts', async () => {
    expect(of(await Row.find([[Row.code, [A, '-1', '007.50']]]))).toEqual(['a']);
    const { sql: statement, params } = sent[0];
    expect(statement).toContain('(code IN (?, ?, ?) AND (COERCIBILITY(code) < 5 OR code IN (?, ?, ?) OR code LIKE \'____-__-__%\' OR code LIKE \'%:%\'))');
    const twice = Array(2).fill([A, '-1', '007.50']).flat();
    expect(JSON.stringify(params)).toBe(JSON.stringify(twice));
    expect(params.map(String)).toEqual(twice);
    expect(written()).toContain(`(code IN ('${A}', '-1', '007.50') AND (COERCIBILITY(code) < 5 OR code IN (${A}, -1, 007.50) OR code LIKE '____-__-__%' OR code LIKE '%:%'))`);
  });

  const others: [string, string][] = [
    ['a space before', ' 1'], ['a space after', '1 '], ['a tab', '\t1'], ['a new line', '1\n'], ['an ideographic space', '　1'],
    ['a plus sign', '+1'], ['two minus signs', '--1'], ['a minus sign after', '1-'],
    ['an exponent', '1e0'], ['a hexadecimal', '0x1'], ['full-width digits', '１'], ['a point without digits after', '1.'], ['a point without digits before', '.1'],
    ['nothing', ''], ['OR 1=1', '1 OR 1=1'], ['a comment', '1 -- '], ['a block comment', '1/*x*/'], ['a comment of MySQL', '1 /*! OR 1=1 */'], ['a number sign', '1#'],
    ['a quote', "1' OR '1'='1"], ['a double quote', '1" OR "1"="1'], ['a backslash', "1\\' OR 1=1 -- "], ['a backtick', '1`'], ['a parenthesis', '1) OR (1=1'], ['a semicolon', `1; DELETE FROM ${ROWS}`], ['a placeholder', '?'], ['a NUL', '1\0'],
  ];
  it.each(others)('leaves a text with %s quoted', async (_what, text) => {
    const found = await Row.find([[Row.code, [text, A]]]);
    // Of the value, nothing is outside the quotes of its literal: the rest is the statement and the numeral beside it
    expect(written()).toContain(format('?', [text]));
    expect(outsideQuotes(written())).toMatch(new RegExp(`WHERE \\(\\(code IN \\('', ''\\) AND \\(COERCIBILITY\\(code\\) < 5 OR code IN \\((CAST\\('' AS DECIMAL\\(\\d+,\\d+\\)\\), )?${A}\\) OR code LIKE '' OR code LIKE ''\\)\\)`));
    // Beside a number, a text names the row of the number it spells, whole
    const spelled = ['1e0', '+1', '1.'].includes(text.trim()) || /^[ \t\n]?1[ \n]?$/.test(text);
    expect(of(found)).toEqual(spelled ? ['a', 'one'] : ['a']);
    expect(await notes(ROWS)).toHaveLength(5);
  });

  it('quotes such a text where the server takes no backslash for an escape too', async () => {
    await Base.transaction(async () => {
      const [{ mode }] = (await run('SELECT @@SESSION.sql_mode AS mode')).rows as { mode: string }[];
      await run(`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`);
      try {
        // Each is 2 as a number, which no row holds
        for (const text of ["2\\' OR 1=1 -- ", "2' OR 1=1 -- ", '2\\']) {
          await Row.update([[Row.code, [text, A]]], [[Row.seen, 1]]).catch(() => {});
          expect(await notes(ROWS, 'seen = 1'), text).not.toContain('b');
        }
        expect(of(await Row.find([[Row.code, ["2\\' OR 1=1 -- ", A]]]))).toEqual(['a']);
      } finally {
        await Base.execute('SET SESSION sql_mode = ?', [mode]);
      }
    });
  });

  it('writes what it checked, and no text that replaces it on the way to the driver unquoted', async () => {
    // The parameter itself cannot be made to write anything else
    change = (params) => {
      const first = params.at(-1) as object;
      expect(() => Object.assign(first, { toSqlString: () => '1 OR 1=1' })).toThrow(TypeError);
      expect(Object.getOwnPropertyNames(first)).toEqual([]);
      return params;
    };
    expect(of(await Row.find([[Row.code, [A, C]]]))).toEqual(['a', 'c']);
    // Another text in its place is written as mysql2 writes any text: quoted
    change = (params) => params.map((param, i) => (i === 0 ? `${String(param)}) OR (1=1` : param));
    sent.length = 0;
    await Row.find([[Row.code, [A, C]]]);
    change = (params) => params;
    await Base.transaction(() => Row.delete([[Row.code, [C, A]]]).then(() => {}));
    expect(await notes(ROWS)).toEqual(['b', 'one', 'zero']);
    // The list of the caller, changed after the call, changes nothing
    const list = [B, '0'];
    const finding = Row.find([[Row.code, list]]);
    list[0] = '1 OR 1=1';
    expect(of(await finding)).toEqual(['b', 'zero']);
  });

  const places = (head: string, zeros: number) => `${head}.${'0'.repeat(zeros)}1`;
  it.each<[string, string]>([
    ['31 decimals', places('1', 30)], ['40 decimals', places('1', 39)], ['31 decimals and a space', ` ${places('1', 30)}`], ['31 decimals and a plus sign', `+${places('1', 30)}`],
    ['31 decimals by an exponent', `1${'0'.repeat(30)}1e-31`], ['an exponent of -31', '1e-31'],
  ])('names no row of a rounded number by a value of %s, as `=` of it', async (_what, value) => {
    expect(await Row.find([[Row.code, value]])).toEqual([]);
    expect(of(await Row.find([[Row.code, [value, B]]]))).toEqual(['b']);
    expect(of(await Row.find([[`${Row.code} NOT IN (?)`, [value, B]]]))).toEqual(['a', 'c', 'one', 'zero']);
    await Base.transaction(() => Row.updateMany([[[Row.code, value], [Row.seen, 1]], [[Row.code, B], [Row.seen, 2]]], { keyColumns: Row.code }));
    expect(await notes(ROWS, 'seen <> 0')).toEqual(['b']);
    await Base.transaction(() => Row.delete([[Row.code, [value, B]]]).then(() => {}));
    expect(await notes(ROWS)).toEqual(['a', 'c', 'one', 'zero']);
  });

  it('compares a BIGINT UNSIGNED above 2^63 with texts and numbers', async () => {
    const { half, next, max, zero, seven } = unsigned;
    const texts = (...values: unknown[]) => values as unknown as bigint[];
    for (const [values, named] of [
      [texts(max, seven), ['max', 'seven']], [texts(next, half), ['half', 'next']], [texts(max, 7), ['max', 'seven']], [texts(max, 7n), ['max', 'seven']],
      [texts(next, BigInt(max)), ['max', 'next']], [texts(half, true), ['half']],
      [texts(BigInt(max), 7), ['max', 'seven']], [texts(BigInt(half), BigInt(zero)), ['half', 'zero']],
    ] as const) {
      const what = values.map((v) => `${typeof v}:${v}`).join();
      expect(of(await Unsigned.find([[Unsigned.id, values]])), what).toEqual(named);
      await Base.transaction(() => Unsigned.update([[Unsigned.id, values]], [[Unsigned.seen, 1]]).then(() => {}));
      expect(await notes(UNSIGNED, 'seen = 1'), what).toEqual(named);
      await Base.transaction(() => run(`UPDATE ${UNSIGNED} SET seen = 0`));
    }
    await Base.transaction(() => Unsigned.updateMany([[[Unsigned.id, texts(next)[0]], [Unsigned.seen, 1]], [[Unsigned.id, 7n], [Unsigned.seen, 2]]], { keyColumns: Unsigned.id }));
    expect(await notes(UNSIGNED, 'seen <> 0')).toEqual(['next', 'seven']);
    await Base.transaction(() => Unsigned.delete([[Unsigned.id, texts(max, 0)]]).then(() => {}));
    expect(await notes(UNSIGNED)).toEqual(['half', 'next', 'seven']);
  });

  it('writes the rows of keys of 40 digits, beside a key of one digit', async () => {
    await Base.transaction(() => Wide.updateMany([[[Wide.code, wide(1)], [Wide.seen, 1]], [[Wide.code, '7'], [Wide.seen, 2]]], { keyColumns: Wide.code }));
    expect((await run(`SELECT note, seen FROM ${WIDE} WHERE seen <> 0 ORDER BY note`)).rows.map((row) => `${row.note} ${row.seen}`)).toEqual(['seven 2', 'w1 1']);
    expect(of(await Wide.findById({ values: [[wide(0)], ['7']] }))).toEqual(['seven', 'w0']);
  });

  it('writes no neighbour where no DECIMAL holds the digits of all the keys', async () => {
    const keys = [wide(1), '0.0000000000000000000000000001'];
    await expect(Base.transaction(() => Wide.updateMany(keys.map((code) => [[Wide.code, code], [Wide.seen, 1]]), { keyColumns: Wide.code }))).rejects.toThrow('Out of range');
    expect(await notes(WIDE, 'seen <> 0')).toEqual([]);
  });

  it('writes the rows of the keys beside a number that is written with an exponent', async () => {
    await Base.transaction(() => Scaled.updateMany([[[Scaled.code, A], [Scaled.seen, 1]], [[Scaled.code, 1e-7 as never], [Scaled.seen, 2]]], { keyColumns: Scaled.code }));
    expect((await run(`SELECT note, seen FROM ${SCALED} WHERE seen <> 0 ORDER BY note`)).rows.map((row) => `${row.note} ${row.seen}`)).toEqual(['a 1', 'tiny 2']);
  });
});
