/**
 * The ways to write a condition, an order and a value besides `[column, value]`: the objects the columns make, `Conditions`,
 * NULLS FIRST / LAST, `dbNow()` / `dbRaw()` / `dbDynamic()`, and the keys a write gives back. Each gives the same with the
 * generated code, on the three databases.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, Conditions, DBModel, dbDynamic, dbIn, dbNow, dbRaw, hasMany, Middleware, model, parentRef, SKIP, sql, type ColumnsOf, type CondsOf, type PkeyResult, Values } from '../../src';
import { boundAndDirect, CONFIG, DIALECTS, type Dialect } from '../helpers/bound';
import { Key, KeysRepo, MadeRepo } from './authored/keys-repo';
import { CastsRepo, Item, TuplesRepo, TwiceRepo, WritingRepo } from './authored/writing-repo';

const U = [1, 2, 3, 4].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const table = (dialect: Dialect): string => {
  const [uuid, time] = { postgres: ['UUID', 'TIMESTAMP(3)'], mysql: ['CHAR(36)', 'DATETIME(3)'], sqlite: ['TEXT', 'TEXT'] }[dialect];
  return `CREATE TABLE wr_items (id BIGINT PRIMARY KEY, n BIGINT, t VARCHAR(20), u ${uuid}, b BOOLEAN, at ${time})`;
};
const schema = (dialect: Dialect): string[] => [
  'DROP TABLE IF EXISTS wr_items',
  table(dialect),
  `INSERT INTO wr_items (id, n, t, u, b) VALUES (1, 10, 'a', '${U[0]}', TRUE), (2, 20, 'ab', '${U[1]}', TRUE), (3, NULL, 'b', '${U[2]}', FALSE), (4, 30, NULL, '${U[3]}', FALSE)`,
];

// @verifies COND-10, COND-9-01, COND-8-01, COND-12, COND-10-01, RAW-2-3
describe.each(DIALECTS)('the ways of writing (%s)', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/writing-repo.ts',
    behavior: 'WritingRepo',
    target: WritingRepo,
    tables: ['wr_items'],
    schema,
    // The rows of `touched` and `createdNow` hold the time they were written.
    row: ({ at, ...row }) => ({ ...row, at: at === null ? null : 'a time' }),
    calls: {
      inRange: [[5n, 25n], [10n, 11n]],
      constants: [[]],
      byText: [['a%', 'a'], ['z%', 'a']],
      byUuids: [[[U[0], U[1]], U[1]], [[], U[1]]],
      byNumbers: [[[10n], 0n, 20n], [[], 0n, 20n]],
      either: [[20n, U[3]]],
      special: [[[10n, 20n], 'AB'], [[], 'a']],
      listInQuery: [[['a'], [U[3]]], [[], [U[1]]], [[], []]],
      listLeftOut: [[[U[0]], 'b'], [[], 'b']],
      listBeside: [[['a', 'ab']], [[]]],
      listLeftOutBeside: [[['ab']], [[]]],
      renamed: [[1n, 'z'], [99n, 'z']],
      nulls: [[]],
      ascFirst: [[]],
      ascLast: [[]],
      descFirst: [[]],
      descLast: [[]],
      increment: [[1n, 5n]],
      touched: [[1n]],
      createdNow: [[9n]],
      removed: [[15n]],
    },
  }, dialect);

  it('gives the rows it names', async () => {
    await Middleware.run(async () => {
      await seed();
      for (const m of [own, methods]) {
        const ids = async (name: string, ...args: unknown[]): Promise<unknown[]> => ((await m[name](...args)) as { id: bigint }[]).map((r) => r.id);
        expect(await ids('inRange', 5n, 25n)).toEqual([1n, 2n]);
        expect(await ids('constants')).toEqual([1n, 2n]);
        expect(await m.byText('a%', 'a')).toMatchObject({ id: 2n });
        expect(await m.byUuids([U[0], U[1]], U[1])).toBe(1);
        expect(await m.byNumbers([10n], 0n, 20n)).toBe(1);
        expect(await m.either(20n, U[3])).toBe(3);
        expect(await ids('special', [10n, 20n], 'AB')).toEqual([2n]);
        expect(await ids('listInQuery', ['a'], [U[3]])).toEqual([1n, 4n]);
        expect(await ids('listLeftOut', [U[0]], 'b')).toEqual([2n, 3n]);
        expect(await ids('listLeftOut', [], 'b')).toEqual([3n]);
        expect(await ids('listBeside', ['a', 'ab'])).toEqual([2n]);
        expect(await ids('listLeftOutBeside', ['ab'])).toEqual([3n]);
        expect(await m.nulls()).toBe(1);
        expect(await ids('ascFirst')).toEqual([3n, 1n, 2n, 4n]);
        expect(await ids('ascLast')).toEqual([1n, 2n, 4n, 3n]);
        expect(await ids('descFirst')).toEqual([3n, 4n, 2n, 1n]);
        expect(await ids('descLast')).toEqual([4n, 2n, 1n]);
      }
    });
    for (const m of [own, methods]) {
      await Middleware.run(async () => {
        await seed();
        await DBModel.transaction(async () => {
          expect(await m.increment(1n, 5n)).toMatchObject([{ id: 1n, n: 15n, t: 'raw' }]);
          expect(await m.touched(1n)).toBe(1);
          expect(await m.createdNow(9n)).toBe(1);
          expect(await m.removed(15n)).toBe(3);
        });
      });
    }
  });

  it('takes the conditions and the values a builder gives', async () => {
    await Middleware.run(async () => {
      await seed();
      const where = new Conditions<InstanceType<typeof Item>>();
      where.add(Item.b, true);
      where.addRaw(`${Item.t} LIKE ?`, 'a_');
      where.addSql(sql`${Item.n} > ?`, 10n);
      expect((await Item.find(where.build())).map((r) => r.id)).toEqual([2n]);
      expect((await Item.findOne(where.build()))?.id).toBe(2n);
      expect(await Item.count(where.build())).toBe(1);

      const values = new Values<InstanceType<typeof Item>>();
      values.add(Item.at, dbNow()).add(Item.n, dbRaw('n + 1'));
      const before = Date.now();
      await DBModel.transaction(() => Item.update(where.build(), values.build()));
      const [row] = await Item.find(where.build());
      expect(row.n).toBe(21n);
      expect(row.at).not.toBeNull();
      // Within the clocks of the two hosts, in either of the two readings of a time without a zone.
      const at = Date.parse(`${row.at!.replace(' ', 'T').replace(/(Z|[+-]\d\d(:?\d\d)?)$/, '')}Z`);
      expect([0, 9].some((h) => Math.abs(at - h * 3_600_000 - before) < 60_000), row.at!).toBe(true);

      await DBModel.transaction(() => Item.delete(where.build()));
      expect(await Item.count([])).toBe(3);
    });
  });

  it('compares a Date as the column stores it', async () => {
    await Middleware.run(async () => {
      await seed();
      const [at, later] = [new Date('2024-01-02T03:04:05.678Z'), new Date('2024-01-02T03:04:06.000Z')];
      await DBModel.transaction(() => Item.update([[Item.id, 1n]], [[Item.at, at]]));
      for (const conditions of [[[Item.at, at]], [[sql`${Item.at} = ?`, at]], [sql`${Item.at} = ${at as never}`], [[sql`${Item.at} BETWEEN ? AND ?`, [at, later]]]] as const) {
        expect(await Item.count(conditions as never)).toBe(1);
      }
    });
  });

  it('writes the time of the database in every write', async () => {
    await Middleware.run(async () => {
      await seed();
      await DBModel.transaction(async () => {
        await Item.createMany([[[Item.id, 5n], [Item.at, dbNow()]], [[Item.id, 6n], [Item.at, dbNow()]]]);
        await Item.updateMany([[[Item.id, 1n], [Item.at, dbNow()]], [[Item.id, 2n], [Item.at, dbNow()]]], { keyColumns: Item.id });
      });
      expect(await Item.count([sql`${Item.at} IS NOT NULL`])).toBe(4);
      await DBModel.transaction(() => Item.updateMany(
        [1n, 2n].map((id) => [[Item.id, id], [Item.t, `t${id}`], [Item.n, dbDynamic('n + ?', [id])]]), { keyColumns: Item.id },
      ));
      const rows = await Item.find([[Item.id, [1n, 2n]]], { order: Item.id.asc() });
      expect(rows.map((r) => [r.t, r.n])).toEqual([['t1', 11n], ['t2', 22n]]);
      await DBModel.transaction(() => Item.updateMany(
        [1n, 2n].map((id) => [[Item.id, id], [Item.t, dbRaw("'same'")], [Item.n, dbRaw('n + 1')]]), { keyColumns: Item.id },
      ));
      expect((await Item.find([[Item.t, 'same']], { order: Item.id.asc() })).map((r) => r.n)).toEqual([12n, 23n]);
    });
  });
});

// @verifies CRUD-2-01, GEN-5-01
describe.each(DIALECTS)('the keys a write gives back (%s)', (dialect) => {
  const [time, uuid] = { postgres: ['TIMESTAMP(3)', 'UUID'], mysql: ['DATETIME(3)', 'CHAR(36)'], sqlite: ['TEXT', 'TEXT'] }[dialect];
  const big = 9_007_199_254_740_993n;
  const [at, u, d] = ['2024-01-02 03:04:05.678', U[0], '2024-01-02'];
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/keys-repo.ts',
    behavior: 'KeysRepo',
    target: KeysRepo,
    tables: ['wk_items'],
    schema: () => [
      'DROP TABLE IF EXISTS wk_items',
      `CREATE TABLE wk_items (a BIGINT, at ${time}, b BOOLEAN, u ${uuid}, d DATE, t VARCHAR(9), PRIMARY KEY (a, at, b, u, d))`,
      `INSERT INTO wk_items (a, at, b, u, d) VALUES (1, '${at}', FALSE, '${u}', '${d}'), (${big}, '${at}', TRUE, '${u}', '${d}')`,
    ],
    calls: {
      read: [[1n], [big]],
      create: [[2n, at, u, d], [big + 2n, at, u, d]],
      createMany: [[[{ a: 2n, at, u, d }, { a: big + 2n, at, u, d }]], [[]]],
      update: [[1n, 'x'], [big, 'x'], [5n, 'x']],
      updateKept: [[1n, 'x'], [big, 'x'], [5n, 'x']],
      updateMany: [[[{ a: 1n, at, b: false, u, d, t: 'x' }, { a: big, at, b: true, u, d, t: 'y' }]], [[]]],
      remove: [[1n], [big]],
      rename: [[1n, 'x'], [big, 'x']],
    },
  }, dialect);

  it('gives each as a read of its column gives it', async () => {
    for (const m of [own, methods]) {
      await Middleware.run(async () => {
        await seed();
        await DBModel.transaction(async () => {
          const [{ at: time }] = (await m.read(big)) as { at: string }[];
          const values = async (name: string, ...args: unknown[]): Promise<unknown> => ((await m[name](...args)) as PkeyResult).values;
          expect(await values('create', big + 2n, at, u, d)).toEqual([[big + 2n, time, true, u, d]]);
          expect(await values('createMany', [{ a: 2n, at, u, d }, { a: big + 4n, at, u, d }])).toEqual([[2n, time, true, u, d], [big + 4n, time, true, u, d]]);
          expect(await values('update', 1n, 'x')).toEqual([[1n, time, false, u, d]]);
          expect(await values('updateMany', [{ a: big, at, b: true, u, d, t: 'x' }])).toEqual([[big, time, true, u, d]]);
          expect(await values('remove', big)).toEqual([[big, time, true, u, d]]);
        });
      });
    }
  });

  it('are what findById takes', async () => {
    await Middleware.run(async () => {
      await seed();
      await DBModel.transaction(async () => {
        const created: PkeyResult = await Key.create([[Key.a, 2n], [Key.at, at], [Key.b, true], [Key.u, u], [Key.d, d], [Key.t, 'x']], { returning: true });
        expect(await Key.findById(created)).toMatchObject([{ a: 2n, t: 'x' }]);
        const updated: PkeyResult = await Key.update([[Key.a, 1n]], [[Key.t, 'y']], { returning: true });
        expect(await Key.findById(updated)).toMatchObject([{ a: 1n, t: 'y' }]);
        const none: PkeyResult | null = await Key.delete([[Key.a, 1n]]);
        expect(none).toBeNull();
      });
    });
  });
});

// @verifies CRUD-4-1
describe.each(DIALECTS)('the keys of the rows a write creates (%s)', (dialect) => {
  const id = { postgres: 'BIGSERIAL', mysql: 'BIGINT AUTO_INCREMENT', sqlite: 'INTEGER' }[dialect];
  const big = 9_007_199_254_740_993n;
  boundAndDirect({
    source: 'test/integration/authored/keys-repo.ts',
    behavior: 'MadeRepo',
    target: MadeRepo,
    tables: ['wk_notes', 'wk_codes'],
    // MySQL numbers the rows of `INSERT ... SELECT` in the generated code with other gaps than those of the `VALUES` of DBModel.
    gapped: dialect === 'mysql' ? ['madeOrIgnore'] : [],
    schema: () => [
      'DROP TABLE IF EXISTS wk_notes', 'DROP TABLE IF EXISTS wk_codes',
      `CREATE TABLE wk_notes (id ${id} PRIMARY KEY, code VARCHAR(9) UNIQUE, t VARCHAR(9))`,
      'CREATE TABLE wk_codes (code VARCHAR(9), n BIGINT, t VARCHAR(9), PRIMARY KEY (code, n))',
      `INSERT INTO wk_notes (id, code) VALUES (${big}, 'there')`,
      "INSERT INTO wk_codes (code, n) VALUES ('there', 1)",
      ...(dialect === 'postgres' ? [`SELECT setval('wk_notes_id_seq', ${big})`] : []),
    ],
    calls: {
      made: [['a']],
      madeThenRead: [['a']],
      madeMany: [[[{ code: 'a' }, { code: 'b' }]], [[{ code: 'a', t: 'x' }, { code: 'b' }]], [[]]],
      own: [[5n, 'a'], [big + 2n, 'a']],
      ownMany: [[[{ id: 5n, code: 'a' }, { id: big + 2n, code: 'b' }]], [[]]],
      byId: [[5n, 'a'], [big, 'a'], [big, 'there']],
      byCode: [['a', 'x'], ['there', 'x']],
      byCodes: [[[{ code: 'there', t: 'x' }, { code: 'z', t: 'y' }]], [[]]],
      orIgnore: [['a'], ['there']],
      madeOrIgnore: [[['a', 'b', 'c'].map((code) => ({ code }))], [['a', 'there', 'b', 'b', 'c'].map((code) => ({ code }))], [['there', 'there'].map((code) => ({ code }))], [[{ code: 'a', t: 'x' }, { code: 'there', t: 'x' }, { code: 'b' }]], [[]]],
      givenManyOrIgnore: [[[{ code: 'there', n: 1n }, { code: 'there', n: 2n }, { code: 'b', n: big }, { code: 'b', n: big }]], [[]]],
      idOrMade: [[[{ id: 5n, code: 'a' }, { id: 7n, code: 'b' }]], ...(dialect === 'postgres' ? [] : [[[{ id: null, code: 'a' }, { id: null, code: 'b' }]]]), [[]], // PostgreSQL makes none for a NULL
        ...(dialect === 'mysql' ? [[0n, 0n], [0n, 5n, 0n], [null, 5n, 0n], [5n, 0n, 0n], [null, 0n, null]].map((ids) => [ids.map((id, i) => ({ id, code: `c${i}` }))] as [unknown]) : [])],
      idOrLeftOut: [[[{ id: 5n, code: 'a' }, { id: 7n, code: 'b' }]], [[{ code: 'a' }, { code: 'b' }]], [[]]],
      given: [['a', 1n], ['a', big]],
      givenThenRead: [['a', big]],
      givenMany: [[[{ code: 'b', n: 2n }, { code: 'a', n: big }]], [[{ code: 'b', n: 2n, t: 'x' }, { code: 'a', n: big, t: 'y' }]], [[]]],
      givenByKey: [['a', 1n, 'x'], ['there', 1n, 'x']],
      givenOrIgnore: [['a', 1n], ['there', 1n]],
    },
  }, dialect);
});

// @verifies REL-3
describe.each(DIALECTS)('the order of a relation (%s)', (dialect) => {
  boundConfig(dialect);

  @model('wr_items')
  class RowModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() n?: bigint;
    @column.boolean() b?: boolean;
    @hasMany(() => [Row.b, Row.b], { order: () => [Row.n.descNullsLast(), Row.id.asc()] }) declare all: Promise<RowModel[]>;
    @hasMany(() => [Row.b, Row.b], { order: () => Row.n.ascNullsFirst(), limit: 1, where: () => ({ ...Row.id.gt(0n) }) }) declare first: Promise<RowModel[]>;
  }
  const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

  it('puts the NULLs where it says', async () => {
    for (const s of schema(dialect)) await DBModel.execute(s);
    const rows = await Row.find({ ...Row.id.in([1n, 3n]) }, { order: Row.id.asc() });
    expect(await Promise.all(rows.map(async (r) => (await r.all).map((x) => x.id)))).toEqual([[2n, 1n], [4n, 3n]]);
    expect(await Promise.all(rows.map(async (r) => (await r.first).map((x) => x.id)))).toEqual([[1n], [3n]]);
    await DBModel.execute('DROP TABLE wr_items');
  });
});

// @verifies COND-13
// @verifies FR-023-01
describe('what the types refuse', () => {
  @model('wt_items')
  class OtherModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
  }
  const Other = OtherModel as typeof OtherModel & ColumnsOf<OtherModel>;

  @model('wt_typed')
  class TypedModel extends DBModel {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
    @column.text() state?: 'on' | 'off';
    @column.boolean() flag?: boolean;
    @column.float() score?: number;
    @column.datetime() at?: string;
    @column.date() day?: string;
    @column.decimal() price?: string;
    @column.uuid() ref?: string;
    @column.stringArray() tags?: string[];
    @column.intArray() ints?: number[];
    @column.numericArray() nums?: (number | null)[];
    @column.booleanArray() flags?: (boolean | null)[];
    @column.datetimeArray() times?: (string | null)[];
    @column.json<{ a: number }>() data?: { a: number };
    @column.passthrough() raw?: unknown;
  }
  const T = TypedModel as typeof TypedModel & ColumnsOf<TypedModel>;
  const names = ['a', 'b'];

  // A value whose type is not known, as `PkeyResult.values` and a row of `execute()` give it.
  const read = undefined as unknown;
  const written = { key: [], values: [] } as PkeyResult;
  const loose = undefined as any;

  // A column named by a type parameter, alone in its list of conditions or in its row; and a value of unknown type
  function byKey<K extends 'id' | 'name'>(k: K, v: NonNullable<TypedModel[K]>, u: unknown) {
    return [
      () => T.find([[T[k], v]]), () => T.findOne([[T[k], v]]), () => T.count([[T[k], v]]), () => T.delete([[T[k], v]]),
      () => T.update([[T[k], v]], [[T.name, 'a']]), () => T.find([T.or([[T[k], v]])]), () => T.find([T.exists([[T[k], v]])]),
      () => T.find([T.inSubquery([[T.id, T.id]], [[T[k], v]])]), () => T.createMany([[[T[k], v]]]),
      () => T.find([[T[k], u]]), () => T.findOne([[T[k], u]]), () => T.count([[T[k], u]]), () => T.delete([[T[k], u]]),
      () => T.update([[T[k], u]], [[T.name, u]]), () => T.update([[T.id, 1n]], [[T[k], u]]), () => T.find([T.or([[T[k], u]])]),
      () => T.find([T.exists([[T[k], u]]), T.notExists([[T[k], u]])]),
      () => T.find([T.inSubquery([[T.id, T.id]], [[T[k], u]]), T.notInSubquery([[T.id, T.id]], [[T[k], u]])]),
      () => T.create([[T[k], u]]), () => T.createMany([[[T[k], u]]]), () => T.updateMany([[[T.id, 1n], [T[k], u]]], { keyColumns: T.id }),
      () => new Conditions<InstanceType<typeof T>>().add(T[k], u).or([[T[k], u]]),
      () => new Values<InstanceType<typeof T>>().add(T[k], u),
    ];
  }

  // A value of unknown type of one column, in the calls `taken` does not have it in
  const unknownValues = [
    () => T.findOne([[T.id, read]]), () => T.count([[T.id, read]]), () => T.delete([[T.id, read]]),
    () => T.update([[T.id, read]], [[T.name, read]]), () => T.create([[T.id, read], [T.name, read]]),
    () => T.find([T.or([[T.id, read]]), T.exists([[T.id, read]]), T.inSubquery([[T.id, T.id]], [[T.name, read]])]),
    () => new Conditions<InstanceType<typeof T>>().addSql(sql`${T.id} > ?`, read),
  ];

  // What a method takes, handed on to it
  const handed = [
    (x: Parameters<typeof T.find>[0]): Promise<TypedModel[]> => T.find(x), (x: Parameters<typeof T.findOne>[0]) => T.findOne(x),
    (x: Parameters<typeof T.count>[0]) => T.count(x), (...a: Parameters<typeof T.find>) => T.find(...a),
    (x: Parameters<typeof T.update>[0], y: Parameters<typeof T.update>[1]) => T.update(x, y),
    (x: Parameters<typeof T.delete>[0]) => T.delete(x), (x: Parameters<typeof T.create>[0]) => T.create(x),
    (x: Parameters<typeof T.createMany>[0]) => T.createMany(x), (x: Parameters<typeof T.updateMany>[0]) => T.updateMany(x, { keyColumns: T.id }),
    (...a: Parameters<typeof T.or>) => T.or(...a), (x: Parameters<typeof T.exists>[0]) => T.exists(x),
    (x: Parameters<typeof T.notExists>[0]) => T.notExists(x),
    (x: Parameters<typeof T.inSubquery>[1]) => T.inSubquery([[T.id, T.id]], x),
    (x: Parameters<typeof T.notInSubquery>[1]) => T.notInSubquery([[T.id, T.id]], x),
  ];

  // Conditions typed for `DBModel`, as code over any model passes them on
  const over = undefined as unknown as CondsOf<typeof DBModel>;
  const passedOn = [
    () => T.find(over), () => T.findOne(over), () => T.count(over), () => T.delete(over), () => T.delete(over, { returning: true }),
    () => T.update(over, [[T.name, 'a']]), () => T.update(over, [[T.name, 'a']], { returning: true }), () => T.find([T.or(over, over)]),
    () => Based.find(ofBase),
  ];

  // A model of a second database, and conditions typed for its base class
  const BaseDB = DBModel.createDBBase({ driver: 'sqlite', database: ':memory:' });
  @model('wt_based')
  class BasedModel extends BaseDB {
    @column.bigint({ primaryKey: true }) id?: bigint;
  }
  const Based = BasedModel as typeof BasedModel & ColumnsOf<BasedModel>;
  const ofBase = undefined as unknown as CondsOf<typeof BaseDB>;

  // A composite key with a list of rows: built by `map` or an array of no known length, in each call
  const pairs = [[1n, 2n]] as bigint[][];
  const composite = [
    () => T.find([[[T.id, T.name], names.map((name) => [1n, name])]]),
    () => T.findOne([[[T.name, T.id], names.map((name) => [name, 1n])]]),
    () => T.count([[[T.id, T.name], names.map((name) => [1n, name] as const)]]),
    () => T.update([[[T.id, T.id], pairs]], [[T.name, 'a']]),
    () => T.delete([[[T.id, T.id], pairs]] as const),
    () => T.find([T.or([[[T.id, T.id], pairs]], [[T.id, 1n]])]),
    () => T.find([[[T.id, T.id], pairs], T.exists([[T.id, 1n]])]),
  ];

  // What the same calls take: compiled here, not run.
  const taken = [
    // A text or decimal column takes a bigint: the column's type says `string` for both
    () => T.find([[T.price, 5n], [T.price, [5n, 6n]], [T.name, 1n], [sql`${T.price} > ?`, 5n], [[T.id, T.price], [[1n, 5n]]]]),
    () => T.create([[T.price, 5n], [T.name, 1n]]),
    () => T.createMany([[[T.price, 5n]], [[T.name, 1n]]]),
    () => T.update([[T.price, 5n]], [[T.price, 6n]]),
    () => T.updateMany([[[T.id, 1n], [T.price, 5n], [T.name, 1n]]], { keyColumns: T.id }),
    () => new Conditions<InstanceType<typeof T>>().add(T.price, 5n).add(T.name, 1n),
    () => new Values<InstanceType<typeof T>>().add(T.price, 5n).add(T.name, 1n),
    () => T.find([[T.id, read], [T.id, written.values[0][0]], [T.id, written.values.map((v) => v[0])], [[T.id, T.name], written.values], [sql`${T.id} > ?`, read], [T.name, loose]]),
    () => T.createMany(written.values.map((v) => [[T.id, v[0]], [T.name, loose]])),
    () => T.updateMany([[[T.id, written.values[0][0]], [T.name, read]]], { keyColumns: T.id }),
    () => new Conditions<InstanceType<typeof T>>().add(T.id, read).add(T.name, loose),
    () => new Values<InstanceType<typeof T>>().add(T.id, written.values[0][0]).add(T.name, loose),
    () => T.find([[T.id, 1n], [T.id, 1], [T.id, [1n, 2n]], [T.id, null], [T.id, undefined], [T.id, SKIP], [T.id, dbIn([1n])], [T.id, parentRef(Item.id)]]),
    () => T.find([[T.at, new Date()], [T.at, '2024-01-02 03:04:05'], [T.day, new Date()], [T.day, '2024-01-02'], [T.at, dbNow()], [T.score, dbDynamic('?', [1])]]),
    () => T.find([[T.state, 'on'], [T.tags, ['a']], [T.nums, [1, null]], [T.data, { a: 1 }], [T.raw, 1], [T.raw, 'x'], [[T.id, T.name], [[1n, 'a'], [2, null]]]]),
    () => T.find([[sql`${T.id} > ?`, 1], [sql`${T.id} IN (?)`, [1n]], [sql`${T.at} BETWEEN ? AND ?`, [new Date(), '2024-01-02']], [sql`${T.name} LIKE ? ESCAPE ?`, ['a%', '\\']]]),
    () => T.find(names.map((name) => [T.name, name])),
    // A column of string literals takes a `string` in a condition; a literal is widened to it there, and is not told from it
    () => T.find([[T.state, names[0]]]), () => T.find([[T.state, 'no']]),
    // the same in a row of createMany, and a `string` in a builder
    () => T.createMany([[[T.state, 'no']]]), () => new Conditions<InstanceType<typeof T>>().add(T.state, names[0]),
    () => T.createMany(names.map((name) => [[T.name, name], [T.id, 1], [T.at, new Date()], [T.price, dbRaw('1.5')], [T.flag, SKIP]])),
    () => T.updateMany(names.map((name) => [[T.id, 1n], [T.name, name], [T.day, null]]), { keyColumns: T.id }),
  ];

  // @verifies COND-13, COL-4, COL-4-01
  const refused = [
    // @ts-expect-error a row of a composite key that is shorter than the key
    () => T.find([[[T.id, T.name], [[1n]]]]),
    // @ts-expect-error rows of no known length that hold a value of neither column
    () => T.delete([[[T.id, T.id], [['a']] as string[][]]]),
    // @ts-expect-error conditions typed for another model
    () => T.find(undefined as unknown as CondsOf<typeof Other>),
    // @ts-expect-error nor in an `or()`
    () => T.find([Other.or([[Other.id, 1n]])]),
    // @ts-expect-error a value written in place is checked, beside conditions that are not
    () => T.find([sql`${T.id} IS NULL`, [T.name, 123]]),
    // @ts-expect-error a column named by a type parameter takes the type it reads, not a number
    <K extends 'id' | 'name'>(k: K, v: number) => T.find([[T[k], v]]),
    // @ts-expect-error nor a boolean
    <K extends 'id' | 'name'>(k: K, v: boolean) => T.find([[T[k], v]]),
    // @ts-expect-error a value of a known type is checked beside one that is not known
    () => T.find([[T.id, read], [T.name, 123]]),
    // @ts-expect-error a `sql` tag of one column, a value of another type
    () => T.find([[sql`${T.id} > ?`, 'x']]),
    // @ts-expect-error a bigint column is not compared with a string
    () => T.find([[T.id, 'abc']]),
    // @ts-expect-error a text column is not compared with a number
    () => T.findOne([[T.name, 1]]),
    // @ts-expect-error a text column is not counted by a number
    () => T.count([[T.name, 123]]),
    // @ts-expect-error a literal of another member of the union, in a builder
    () => new Conditions<InstanceType<typeof T>>().add(T.state, 'no'),
    // @ts-expect-error nor by `Conditions.addSql`
    () => new Conditions<InstanceType<typeof T>>().addSql(sql`${T.state} = ?`, 'no'),
    // @ts-expect-error nor by `Values.add`
    () => new Values<InstanceType<typeof T>>().add(T.state, 'no'),
    // @ts-expect-error boolean
    () => T.find([[T.flag, 1]]),
    // @ts-expect-error float
    () => T.find([[T.score, '1']]),
    // @ts-expect-error datetime
    () => T.find([[T.at, 1]]),
    // @ts-expect-error date
    () => T.find([[T.day, 1]]),
    // @ts-expect-error decimal
    () => T.find([[T.price, 1]]),
    // @ts-expect-error uuid
    () => T.find([[T.ref, 1]]),
    // @ts-expect-error text array
    () => T.find([[T.tags, [1]]]),
    // @ts-expect-error integer array
    () => T.find([[T.ints, ['1']]]),
    // @ts-expect-error numeric array
    () => T.find([[T.nums, ['1']]]),
    // @ts-expect-error boolean array
    () => T.find([[T.flags, [1]]]),
    // @ts-expect-error datetime array
    () => T.find([[T.times, [1]]]),
    // @ts-expect-error json
    () => T.find([[T.data, 1]]),
    // @ts-expect-error an element of an IN list
    () => T.find([[T.id, ['a']]]),
    // @ts-expect-error the second of several conditions
    () => T.find([[T.id, 1n], [T.name, 123]]),
    // @ts-expect-error a composite key, column by column
    () => T.find([[[T.id, T.name], [['a', 'x']]]]),
    // @ts-expect-error a `sql` tag of one column
    () => T.find([[sql`${T.id} > ?`, 'a']]),
    // @ts-expect-error the conditions of an update
    () => T.update([[T.id, 'a']], [[T.name, 'a']]),
    // @ts-expect-error the conditions of a delete
    () => T.delete([[T.id, 'a']]),
    // @ts-expect-error a condition in an `or()`
    () => T.find([T.or([[T.id, 1n]], [[T.name, 123]])]),
    // @ts-expect-error the conditions of a subquery
    () => T.find([T.exists([[T.id, 'a']])]),
    // @ts-expect-error the conditions of an IN subquery
    () => T.find([T.inSubquery([[T.id, T.id]], [[T.name, 1]])]),
    // @ts-expect-error `Conditions.add`
    () => new Conditions<InstanceType<typeof T>>().add(T.name, 123),
    // @ts-expect-error `Conditions.addSql`
    () => new Conditions<InstanceType<typeof T>>().addSql(sql`${T.id} > ?`, 'a'),
    // @ts-expect-error a bigint column is not written a string
    () => T.create([[T.id, 'abc']]),
    // @ts-expect-error a text column is not written a number
    () => T.create([[T.id, 1n], [T.name, 1]]),
    // @ts-expect-error a text column is not written a number, the only pair
    () => T.create([[T.name, 123]]),
    // @ts-expect-error a literal of another member of the union
    () => T.create([[T.state, 'no']]),
    // @ts-expect-error a list is not a value of a column
    () => T.create([[T.id, [1n]]]),
    // @ts-expect-error boolean
    () => T.createMany([[[T.flag, 1]]]),
    // @ts-expect-error float
    () => T.createMany([[[T.score, '1']]]),
    // @ts-expect-error datetime
    () => T.createMany([[[T.at, new Date()]], [[T.at, 1]]]),
    // @ts-expect-error date
    () => T.update([[T.id, 1n]], [[T.day, 1]]),
    // @ts-expect-error decimal
    () => T.update([[T.id, 1n]], [[T.price, 1]]),
    // @ts-expect-error uuid
    () => T.update([[T.id, 1n]], [[T.ref, 1]]),
    // @ts-expect-error text array
    () => T.updateMany([[[T.id, 1n], [T.tags, [1]]]], { keyColumns: T.id }),
    // @ts-expect-error integer array
    () => T.updateMany([[[T.id, 1n], [T.ints, ['1']]]], { keyColumns: T.id }),
    // @ts-expect-error numeric array
    () => T.updateMany([[[T.id, 1n], [T.nums, ['1']]]], { keyColumns: T.id }),
    // @ts-expect-error boolean array
    () => T.create([[T.flags, [1]]]),
    // @ts-expect-error datetime array
    () => T.create([[T.times, [1]]]),
    // @ts-expect-error json
    () => T.create([[T.data, 1]]),
    // @ts-expect-error the key of a row of updateMany
    () => T.updateMany([[[T.id, 'a'], [T.name, 'a']]], { keyColumns: T.id }),
    // @ts-expect-error `Values.add`
    () => new Values<InstanceType<typeof T>>().add(T.name, 123),

    // @ts-expect-error a condition of another model
    () => Item.find([[Other.id, 1n]]),
    // @ts-expect-error a condition of another model
    () => new Conditions<InstanceType<typeof Item>>().add(Other.id, 1n),
    // @ts-expect-error a value of another type
    () => Item.update([[Item.id, 1n]], [[Item.n, 'x']]),
    // @ts-expect-error a value of another type
    () => new Values<InstanceType<typeof Item>>().add(Item.n, 'x'),
    // @ts-expect-error without `returning: true` a write gives null
    async () => Item.findById(await Item.create([[Item.id, 1n]])),
  ];
  it('is refused when it is compiled', () => expect([taken.length, refused.length, byKey('id', 1n, read).length, unknownValues.length, handed.length, passedOn.length, composite.length]).toEqual([23, 62, 23, 7, 14, 9, 7]));
});

function boundConfig(dialect: Dialect): void {
  beforeAll(() => DBModel.setConfig(CONFIG[dialect]));
  afterAll(() => closeAllPools());
}

// @verifies GEN-8, WRITE-1
describe.each(DIALECTS)('a column written twice, and two lists (%s)', (dialect) => {
  boundAndDirect({
    source: 'test/integration/authored/writing-repo.ts',
    behavior: 'TwiceRepo',
    target: TwiceRepo,
    tables: ['wr_items'],
    schema,
    row: ({ at: _at, ...row }) => row,
    calls: {
      created: [[9n, 'second'], [9n]],
      updated: [[1n, 'second'], [1n]],
      createdMany: [[[{ id: 8n, t: 'second' }, { id: 9n }]], [[]]],
      updatedMany: [[[{ id: 1n, t: 'second' }, { id: 2n }]], [[]]],
      found: [[10n, 20n], [10n]],
      foundBy: [[10n, 20n], [20n, 10n]],
      within: [[5n, 15n], [15n, 5n]],
      twoCreates: [[[{ id: 8n, t: 'a' }], [{ id: 9n, n: 1n }, { id: 10n, t: 'c' }]], [[], [{ id: 9n }]], [[{ id: 9n }], []]],
      createAndRemove: [[[{ id: 8n, t: 'a' }], [1n, 2n]], [[], [1n]], [[{ id: 8n }], []]],
      ofTwoLists: [[[1n, 2n], ['a']], [[1n], []], [[], ['a']]],
    },
  }, dialect);
});

// @verifies COND-1
describe.each(DIALECTS)('keys of several columns in a condition (%s)', (dialect) => {
  boundAndDirect({
    source: 'test/integration/authored/writing-repo.ts',
    behavior: 'TuplesRepo',
    target: TuplesRepo,
    tables: ['wr_items'],
    schema,
    row: ({ at: _at, ...row }) => row,
    calls: {
      found: [[1n, 10n, 2n, 20n], [1n, 20n, 4n, 30n], [1n, 20n, 2n, 10n]],
      foundByMixed: [[1n, 'a', 2n], [1n, 'b', 3n]],
      foundByRows: [[[{ id: 1n, n: 10n }, { id: 4n, n: 30n }, { id: 2n, n: 10n }]], [[]]],
      foundByMixedRows: [[[{ id: 1n, t: 'a' }, { id: 3n, t: 'b' }, { id: 2n, t: 'b' }]], [[]]],
      foundByConstants: [[]],
      removed: [[1n, 10n, 2n, 10n], [9n, 9n, 9n, 9n]],
      updated: [[1n, 'a'], [1n, 'ab']],
      either: [[1n, 'a', 30n], [1n, 'b', 20n]],
    },
  }, dialect);
});

// @verifies COND-8-01
describe.each(DIALECTS)('values given a type, and arguments of any name (%s)', (dialect) => {
  boundAndDirect({
    source: 'test/integration/authored/writing-repo.ts',
    behavior: 'CastsRepo',
    target: CastsRepo,
    tables: ['wr_items'],
    schema,
    row: ({ at: _at, ...row }) => row,
    calls: {
      byUuid: [[U[0]]],
      byUuids: [[[U[0], U[3]]], [[]]],
      byCast: [['20', '0'], ['30', '1']],
      byCasts: [[['10', '30', '99']], [[]]],
      byConstants: [[]],
      written: [[9n, '00000000-0000-4000-8000-000000000009', '00000000-0000-4000-8000-00000000000a']],
      named: [[10n, 'b', 'none', 4n, [{ id: 8n, t: 'x' }], 'x'], [99n, 'none', 'none', 99n, [], 'ab']],
    },
  }, dialect);
});
