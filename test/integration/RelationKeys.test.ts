/**
 * The columns and keys of relation loads, batch writes and `findById`, on PostgreSQL, MySQL and SQLite.
 */
import 'reflect-metadata';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, Middleware, SKIP, belongsTo, closeAllPools, column, generateBehaviors, hasMany, model, type Column, type ColumnsOf, type DBConfig } from '../../src';
import { getRelationMeta } from '../../src/decorators';
import { relationDeclOf } from '../../src/scp/decorator-adapter';
import { compileWriteNode } from '../../src/scp/makesql/tx';
import { compileRelationOp } from '../../src/scp/relation';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';
import { Named, T as NAMED } from './authored/named-repo';

/** Unique per run: other sessions share the databases. */
const T = `ts_keys_${process.pid}`;
const CHILD = `${T}_child`;
const PARENT = `${T}_parent`;

type Dialect = 'sqlite' | 'postgres' | 'mysql';

const ROOT = resolve(__dirname, '../..');

const CONFIGS: Record<Dialect, DBConfig> = {
  sqlite: { driver: 'sqlite', database: ':memory:' },
  postgres: pgConfig,
  mysql: mysqlConfig,
};
const SCHEMAS: Record<Dialect, string> = { sqlite: 'main', postgres: 'public', mysql: mysqlConfig.database! };

/** The ways a parent has children: one key or two, all of them or two of each parent. */
const SHAPES = [
  ['one', false, undefined],
  ['two', true, undefined],
  ['oneLimited', false, 2],
  ['twoLimited', true, 2],
] as const;

/** A parent model with one `hasMany` of each shape on `target`. */
function parentOf(target: typeof DBModel): typeof DBModel {
  class Parent extends DBModel {
    @column.bigint({ primaryKey: true }) tenant_id?: bigint;
    @column.bigint({ primaryKey: true }) id?: bigint;
  }
  const P = Parent.asModel() as never as Record<'tenant_id' | 'id', never>;
  const C = target as never as Record<'tenant_id' | 'parent_id', never>;
  for (const [name, pair, limit] of SHAPES) {
    const keys = () => (pair ? [[P.tenant_id, C.tenant_id], [P.id, C.parent_id]] : [P.id, C.parent_id]);
    (hasMany as (...args: unknown[]) => (prototype: object, name: string) => void)(keys, { order: () => 'tenant_id, id', limit })(Parent.prototype, name);
  }
  model(PARENT)(Parent);
  return Parent;
}

@model(CHILD)
class Child extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() parent_id?: bigint;
  @column.text() name?: string;
}

@model(CHILD, { select: 'tenant_id, parent_id, id' })
class ListedChild extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint() parent_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
}

@model(CHILD, { select: '*, id AS copied' })
class ExtendedChild extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() parent_id?: bigint;
  @column.bigint() copied?: bigint;
}

@model(`${CHILD} AS c`)
class AliasedChild extends DBModel {
  @column.bigint({ primaryKey: true }) tenant_id?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() parent_id?: bigint;
  @column.text() name?: string;
}

/** The same table by the name of its schema too. */
const qualifiedChildren = new Map<Dialect, typeof DBModel>(
  (Object.keys(SCHEMAS) as Dialect[]).map((dialect) => {
    @model(`${SCHEMAS[dialect]}.${CHILD}`)
    class QualifiedChild extends DBModel {
      @column.bigint({ primaryKey: true }) tenant_id?: bigint;
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.bigint() parent_id?: bigint;
      @column.text() name?: string;
    }
    return [dialect, QualifiedChild];
  }),
);

const INTERNAL = new Set(['_modelClass', '_relationCache', '_relationContext', '_deferredContext']);
const columnsOf = (row: object): [string, unknown][] => Object.entries(row).filter(([name]) => !INTERNAL.has(name));

async function createFamily(PARENT: string, CHILD: string): Promise<void> {
  await DBModel.execute(`CREATE TABLE ${PARENT} (tenant_id INT, id INT, PRIMARY KEY (tenant_id, id))`);
  // `secret` is a column no model declares
  await DBModel.execute(`CREATE TABLE ${CHILD} (tenant_id INT, id INT, parent_id INT, name VARCHAR(10), secret VARCHAR(10), PRIMARY KEY (tenant_id, id))`);
  await DBModel.execute(`INSERT INTO ${PARENT} VALUES (1, 1), (1, 2), (2, 1)`);
  await DBModel.execute(`INSERT INTO ${CHILD} VALUES (1, 1, 1, 'a', 's'), (1, 2, 1, 'b', 's'), (1, 3, 1, 'c', 's'), (2, 1, 1, 'd', 's')`);
}

async function dropTables(...tables: string[]): Promise<void> {
  for (const table of tables) await DBModel.execute(`DROP TABLE IF EXISTS ${table}`);
}

/** The generated methods of `Named`, by dialect: a generated file binds them when it is first imported. */
const generated = new Map<Dialect, Record<string, unknown>>();

/** Put the code generated for `dialect` behind the methods of `Named`; the returned function takes it off. */
async function generateNamed(dialect: Dialect): Promise<() => void> {
  const methods = Named as unknown as Record<string, unknown>;
  const own = Object.fromEntries(['aliased', 'inMain', 'inPublic', 'inDatabase', 'owners', 'keyless'].map((name) => [name, methods[name]]));
  const restore = () => void Object.assign(methods, own);
  const bound = generated.get(dialect);
  if (bound !== undefined) {
    Object.assign(methods, bound);
    return restore;
  }
  const out = resolve(ROOT, 'conformance/.generated', `named-${dialect}`, 'named-repo.ts');
  mkdirSync(dirname(out), { recursive: true });
  await generateBehaviors({
    source: resolve(ROOT, 'test/integration/authored/named-repo.ts'), behavior: 'Named', dialect, lang: 'typescript', out,
    leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js'),
  });
  await import(out);
  for (const name of Object.keys(own)) expect(methods[name], 'the generated code is in its place').not.toBe(own[name]);
  generated.set(dialect, Object.fromEntries(Object.keys(own).map((name) => [name, methods[name]])));
  return restore;
}

type ParentOfNamed = { tenant_id: bigint; id: bigint } & Record<(typeof SHAPES)[number][0], object[]>;

/** Every relation of `target` is, for every parent, what a `find` of the target returns. */
async function expectRelationsMatchFind(target: typeof DBModel): Promise<void> {
  const Parent = parentOf(target);
  const C = target as never as Record<'tenant_id' | 'parent_id', never>;
  for (const parent of await Parent.find([], { order: 'tenant_id, id' as never })) {
    const { tenant_id, id } = parent as never as { tenant_id: number; id: number };
    for (const [name, pair, limit] of SHAPES) {
      const related = await (parent as never as Record<string, Promise<object[]>>)[name];
      const where = [[C.parent_id, id], ...(pair ? [[C.tenant_id, tenant_id]] : [])] as never;
      const found = (await target.find(where, { order: 'tenant_id, id' as never, limit })) as object[];
      expect(related.map(columnsOf), `${name} of (${tenant_id}, ${id})`).toEqual(found.map(columnsOf));
    }
  }
}

// @verifies REL-2-01, CRUD-1-01
describe.skipIf(skipIntegrationTests)('relation columns and table names', () => {
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    describe(dialect, () => {
      beforeAll(async () => {
        DBModel.setConfig(CONFIGS[dialect]);
        await dropTables(CHILD, PARENT, `${NAMED}_child`, `${NAMED}_parent`);
        await createFamily(PARENT, CHILD);
        await createFamily(`${NAMED}_parent`, `${NAMED}_child`);
      });
      afterAll(async () => {
        await dropTables(CHILD, PARENT, `${NAMED}_child`, `${NAMED}_parent`);
        await closeAllPools();
      });

      it('a related row has the columns of a find() of its model', async () => {
        for (const target of [Child, ListedChild, ExtendedChild]) await expectRelationsMatchFind(target);
      });

      it('a model that names its table with an alias or a schema loads relations', async () => {
        for (const target of [AliasedChild, qualifiedChildren.get(dialect)!]) await expectRelationsMatchFind(target);
        // The generated methods of models that name their table so
        const inSchema = ({ sqlite: 'inMain', postgres: 'inPublic', mysql: 'inDatabase' } as const)[dialect];
        const restore = await generateNamed(dialect);
        const sent: string[] = [];
        const off = DBModel.use(DBModel.createMiddleware({ execute: (next, sql, params) => (sent.push(sql), next(sql, params)) }));
        try {
          await Middleware.run(async () => {
            for (const method of ['aliased', inSchema] as const) {
              const parents = (await Named[method]()) as unknown as ParentOfNamed[];
              expect(parents.map((p) => [p.tenant_id, p.id]), method).toEqual([[1n, 1n], [1n, 2n], [2n, 1n]]);
              for (const [name, pair, limit] of SHAPES) expect(parents[0][name], `${method} ${name}`).toHaveLength(limit ?? (pair ? 3 : 4));
            }
          });
          // Each statement, of a limited relation too, reads `*`, as a find() does
          expect(sent.length).toBeGreaterThan(0);
          for (const sql of sent) expect(sql).toMatch(/\*/);
        } finally {
          off();
          restore();
        }
      }, 60_000);

      it('a key two parents have, in one as a number and in the other as a bigint, reads its children once', async () => {
        const rows = (await parentOf(Child).find([], { order: 'tenant_id, id' })) as unknown as Record<string, unknown>[];
        // As a class with a `typeCastFromDB` of its own may leave them.
        [rows[0].id, rows[1].id, rows[2].tenant_id] = [1, '2', '2'];
        for (const [name, counts] of [['one', [4, 0, 4]], ['two', [3, 0, 1]]] as const) {
          const children = await Promise.all(rows.map(async (row) => (await row[name]) as Child[]));
          expect(children.map((c) => c.length), name).toEqual(counts);
          for (const c of children) expect(new Set(c.map((x) => `${x.tenant_id} ${x.id}`)).size, name).toBe(c.length);
        }
      });

      it('findById() of several keys returns what find() returns', async () => {
        for (const target of [AliasedChild, qualifiedChildren.get(dialect)!, Child, ListedChild, ExtendedChild]) {
          const byId = (await target.findById({ values: [[1, 2], [2, 1], [9, 9]] }, { order: 'tenant_id, id' as never })) as object[];
          const found = (await target.find([['tenant_id * 10 + id IN (?, ?)', [12, 21]]] as never, { order: 'tenant_id, id' as never })) as object[];
          expect(byId.map(columnsOf), target.getTableName()).toEqual(found.map(columnsOf));
          expect(byId).toHaveLength(2);
        }
      });
    });
  }
});

// ── Keys of the types a PostgreSQL array parameter has to name ──

const UUIDS = ['6ba7b810-9dad-11d1-80b4-00c04fd430c8', '7ba7b810-9dad-11d1-80b4-00c04fd430c8'];

@model(`${T}_keyed`)
class Keyed extends DBModel {
  declare static data: Column<Record<string, unknown>, Keyed>;
  declare static tags: Column<string[], Keyed>;
  declare static title: Column<string, Keyed>;
  @column.json() data?: Record<string, unknown>;
  @column.stringArray() tags?: string[];
  @column.text() title?: string;
}

// @verifies REL-1-1, CRUD-6-01
describe.skipIf(skipIntegrationTests)('keys on PostgreSQL', () => {
  const tables = ['keyed', 'spaced'].map((t) => `${T}_${t}`);

  beforeAll(async () => {
    DBModel.setConfig(pgConfig);
    await dropTables(...tables);
    await DBModel.execute(`CREATE TABLE ${T}_spaced (code VARCHAR(6), id INT, note TEXT)`);
    await DBModel.execute(`CREATE TABLE ${T}_keyed (data JSONB, tags TEXT[], title TEXT)`);
    await DBModel.execute(`INSERT INTO ${T}_keyed VALUES ('{"k": 1}', '{a,b}', 'x'), ('{"k": 2}', '{c}', 'y')`);
  });
  afterAll(async () => {
    await dropTables(...tables);
    await closeAllPools();
  });

  it('a relation keyed by UUID and NUMERIC columns finds its children', async () => {
    await dropTables(`${NAMED}_owner`, `${NAMED}_item`);
    await DBModel.execute(`CREATE TABLE ${NAMED}_owner (id INT, owner UUID, amount NUMERIC(10,2))`);
    await DBModel.execute(`CREATE TABLE ${NAMED}_item (owner UUID, amount NUMERIC(10,2))`);
    await DBModel.execute(`INSERT INTO ${NAMED}_owner VALUES (1, '${UUIDS[0]}', 1.50), (2, NULL, NULL)`);
    await DBModel.execute(`INSERT INTO ${NAMED}_item VALUES ('${UUIDS[0]}', 1.50), ('${UUIDS[1]}', 2.50)`);
    const restore = await generateNamed('postgres');
    try {
      await Middleware.run(async () => {
        const first = [{ owner: UUIDS[0], amount: '1.50' }];
        const columns = (rows: object[]) => rows.map((row) => Object.fromEntries(columnsOf(row)));
        const related = (owners: unknown) =>
          (owners as (Record<'byUuid' | 'byNumeric' | 'byBoth', object[]> & { item: object | null })[]).map((o) => ({ byUuid: columns(o.byUuid), byNumeric: columns(o.byNumeric), byBoth: columns(o.byBoth), item: o.item === null ? null : columns([o.item])[0] }));
        const none = { byUuid: [], byNumeric: [], byBoth: [], item: null };
        expect(related(await Named.owners())).toEqual([{ byUuid: first, byNumeric: first, byBoth: first, item: first[0] }, none]);
        // the key set of the one owner read is empty
        expect(related(await Named.keyless(2n))).toEqual([none]);
      });
    } finally {
      restore();
      await dropTables(`${NAMED}_owner`, `${NAMED}_item`);
    }
  }, 60_000);

  it('a batch write of a column declared CHAR keeps the trailing spaces of its values in a VARCHAR or TEXT column', async () => {
    const typeOf = (_table: string, name: string) => (name === 'id' ? 'INTEGER' : 'CHAR(6)');
    const ref = (name: string) => ({ ref: [name] });
    const write = (component: 'Insert' | 'Update', ports: Record<string, unknown>) =>
      compileWriteNode({ id: 'w', component, ports: { table: `${T}_spaced`, batch: 'true', ...ports } } as never, 'postgres', typeOf).sql;
    const rows = async () => (await DBModel.execute(`SELECT code, note FROM ${T}_spaced ORDER BY id`)).rows;

    // The arrays of an insert are in the order of its columns' names, those of an update in [keys…, set columns…]
    await DBModel.execute(write('Insert', { 'values.code': ref('code'), 'values.id': ref('id'), 'values.note': ref('note') }), [['a ', 'b  '], [1, 2], ['c ', 'd  ']]);
    expect(await rows()).toEqual([{ code: 'a ', note: 'c ' }, { code: 'b  ', note: 'd  ' }]);
    await DBModel.execute(write('Update', { 'key.id': ref('id'), 'set.code': ref('code'), 'set.note': ref('note') }), [[1, 2], ['e  ', 'f '], ['g  ', 'h ']]);
    expect(await rows()).toEqual([{ code: 'e  ', note: 'g  ' }, { code: 'f ', note: 'h ' }]);
  });

  it('updateMany() takes a JSONB or an array column as the key', async () => {
    const titles = async () => (await Keyed.find([], { order: Keyed.title.asc() })).map((r) => r.title);
    await DBModel.transaction(async () => {
      await Keyed.updateMany([
        [[Keyed.data, { k: 1 }], [Keyed.title, 'x1']],
        [[Keyed.data, { k: 2 }], [Keyed.title, 'y1']],
      ], { keyColumns: Keyed.data });
    });
    expect(await titles()).toEqual(['x1', 'y1']);
    await DBModel.transaction(async () => {
      await Keyed.updateMany([
        [[Keyed.tags, ['a', 'b']], [Keyed.title, 'x2']],
        [[Keyed.tags, ['c']], [Keyed.title, 'y2']],
      ], { keyColumns: Keyed.tags });
    });
    expect(await titles()).toEqual(['x2', 'y2']);
  });
});

// ── A list of tuples: a tuple that does not hold a value of each column, and SKIP as a value of one ──

@model(`${T}_tuple`)
class Tuple extends DBModel {
  declare static id: Column<bigint, Tuple>;
  declare static n: Column<bigint, Tuple>;
  declare static f: Column<number, Tuple>;
  declare static t: Column<string, Tuple>;
  declare static b: Column<boolean, Tuple>;
  declare static at: Column<string, Tuple>;
  declare static u: Column<string, Tuple>;
  @column.bigint() id?: bigint;
  @column.bigint() n?: bigint;
  @column.float() f?: number;
  @column.text() t?: string;
  @column.boolean() b?: boolean;
  @column.datetime() at?: string;
  @column.uuid() u?: string;
}

// @verifies SQL-2
describe.skipIf(skipIntegrationTests)('a list of tuples', () => {
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    describe(dialect, () => {
      const table = `${T}_tuple`;
      const VALUES = { n: 10n, f: 1.5, t: 'a', b: true, at: '2024-01-02 03:04:05', u: UUIDS[0] };
      const NAMES = Object.keys(VALUES) as (keyof typeof VALUES)[];
      const [float, at, uuid] = { sqlite: ['REAL', 'TEXT', 'TEXT'], postgres: ['DOUBLE PRECISION', 'TIMESTAMP', 'UUID'], mysql: ['DOUBLE', 'DATETIME', 'CHAR(36)'] }[dialect];
      /** A tuple with a value too few, one among whole tuples, and one with a value too many. */
      const WRONG = [[[1]], [[1, 10], [2]], [[1, 10, 10]]].map((tuples) => [[[Tuple.id, Tuple.n], tuples]] as never);
      /** The row 1 by the tuple of its id and its `name`, and SKIP where a second tuple has that value. */
      const skipping = (name: keyof typeof VALUES) => [[[Tuple.id, Tuple[name]], [[1, VALUES[name]], [2, SKIP]]]] as never;
      const ids = async (): Promise<number[]> => (await Tuple.find([], { order: Tuple.id.asc() })).map((r) => Number(r.id));
      const insert = async (): Promise<void> => {
        await DBModel.execute(`DELETE FROM ${table}`);
        await DBModel.execute(`INSERT INTO ${table} VALUES (1, 10, 1.5, 'a', TRUE, '2024-01-02 03:04:05', '${UUIDS[0]}'), (2, 20, 2.5, 'b', FALSE, '2024-01-03 03:04:05', '${UUIDS[1]}')`);
      };

      beforeAll(async () => {
        DBModel.setConfig(CONFIGS[dialect]);
        await dropTables(table);
        await DBModel.execute(`CREATE TABLE ${table} (id INT, n BIGINT, f ${float}, t VARCHAR(40), b BOOLEAN, at ${at}, u ${uuid})`);
        await insert();
      });
      afterAll(async () => {
        await dropTables(table);
        await closeAllPools();
      });

      it('find() fails on a tuple that does not hold a value of each column, and on a SKIP in it', async () => {
        for (const conditions of WRONG) await expect(Tuple.find(conditions)).rejects.toThrow();
        for (const name of NAMES) await expect(Tuple.find(skipping(name)), name).rejects.toThrow('SKIP is not a value');
      });

      it('delete() fails on a tuple that does not hold a value of each column, and on a SKIP in it', async () => {
        for (const conditions of WRONG) await expect(DBModel.transaction(() => Tuple.delete(conditions))).rejects.toThrow();
        for (const name of NAMES) await expect(DBModel.transaction(() => Tuple.delete(skipping(name))), name).rejects.toThrow('SKIP is not a value');
        expect(await ids()).toEqual([1, 2]);
      });
    });
  }
});

@model(`${T}_owner`)
class NumberOwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;

  @hasMany(() => [NumberOwner.id, TextOwned.owner], { order: () => TextOwned.id.asc() })
  declare owned: Promise<TextOwnedModel[]>;

  @hasMany(() => [NumberOwner.id, TextOwned.owner], { order: () => TextOwned.id.asc(), limit: 1 })
  declare firstOwned: Promise<TextOwnedModel[]>;
}
const NumberOwner = NumberOwnerModel as typeof NumberOwnerModel & ColumnsOf<NumberOwnerModel>;

/** Its `owner` is a text column that holds the number of its owner. */
@model(`${T}_owned`)
class TextOwnedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() owner?: string;
}
const TextOwned = TextOwnedModel as typeof TextOwnedModel & ColumnsOf<TextOwnedModel>;

// PostgreSQL does not compare a text column with a number, as the published version does not.
// @verifies REL-1, SQL-2
describe.skipIf(skipIntegrationTests)('a relation from a number key to a text column', () => {
  for (const dialect of ['sqlite', 'mysql'] as const) {
    it(dialect, async () => {
      DBModel.setConfig(CONFIGS[dialect]);
      await dropTables(`${T}_owned`, `${T}_owner`);
      await DBModel.execute(`CREATE TABLE ${T}_owner (id INT PRIMARY KEY)`);
      await DBModel.execute(`CREATE TABLE ${T}_owned (id INT PRIMARY KEY, owner VARCHAR(20))`);
      await DBModel.execute(`INSERT INTO ${T}_owner VALUES (1), (2)`);
      await DBModel.execute(`INSERT INTO ${T}_owned VALUES (10, '1'), (11, '2'), (12, '1')`);
      const owners = await NumberOwner.find([], { order: NumberOwner.id.asc() });
      expect(await Promise.all(owners.map(async (o) => (await o.owned).map((c) => c.id)))).toEqual([[10n, 12n], [11n]]);
      expect(await Promise.all(owners.map(async (o) => (await o.firstOwned).map((c) => c.id)))).toEqual([[10n], [11n]]);
      await dropTables(`${T}_owned`, `${T}_owner`);
      await closeAllPools();
    });
  }
});

@model(`${T}_word_owner`)
class WordOwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() word?: string;

  @hasMany(() => [WordOwner.word, Worded.word], { order: () => Worded.id.asc(), limit: 2 })
  declare firstWorded: Promise<WordedModel[]>;
}
const WordOwner = WordOwnerModel as typeof WordOwnerModel & ColumnsOf<WordOwnerModel>;

@model(`${T}_worded`)
class WordedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() word?: string;
}
const Worded = WordedModel as typeof WordedModel & ColumnsOf<WordedModel>;

// @verifies REL-1, REL-3, FR-001-06
describe.skipIf(skipIntegrationTests)('a relation of a text that is written in another way', () => {
  /** The column of the owner and that of the rows, and the text of each: equal to the database, and not the same text. */
  const WORDS = {
    sqlite: ['TEXT COLLATE NOCASE', 'TEXT COLLATE NOCASE', 'ab', 'AB'],
    postgres: ['CHAR(4)', 'CHAR(6)', 'ab', 'ab'],
    mysql: ['VARCHAR(8)', 'VARCHAR(8)', 'ab', 'AB'],
  } as const;
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    it(`${dialect}: any number of rows with one key is one row of the statement that asks for it`, async () => {
      DBModel.setConfig(CONFIGS[dialect]);
      const [owner, worded, one, other] = WORDS[dialect];
      await dropTables(`${T}_worded`, `${T}_word_owner`);
      await DBModel.execute(`CREATE TABLE ${T}_word_owner (id INT PRIMARY KEY, word ${owner})`);
      await DBModel.execute(`CREATE TABLE ${T}_worded (id INT PRIMARY KEY, word ${worded})`);
      await DBModel.execute(`INSERT INTO ${T}_word_owner VALUES (1, '${one}'), (2, 'cd')`);
      await DBModel.execute(`INSERT INTO ${T}_worded VALUES ${Array.from({ length: 50 }, (_, i) => `(${i + 1}, '${other}')`).join(', ')}`);
      const sent: number[] = [];
      const off = DBModel.use(DBModel.createMiddleware({
        execute: async function (next, sql, params) {
          const result = await next(sql, params);
          sent.push(result.rows.length);
          return result;
        },
      }));
      try {
        const owners = await Middleware.run(async () => {
          const all = await WordOwner.find([], { order: WordOwner.id.asc() });
          return Promise.all(all.map(async (o) => (await o.firstWorded).map((c) => c.id)));
        });
        expect(owners).toEqual([[1n, 2n], []]);
        expect(sent).toEqual([2, 2, 1]); // the owners, the first two rows of the key, and how that is written
      } finally {
        off();
        await dropTables(`${T}_worded`, `${T}_word_owner`);
        await closeAllPools();
      }
    });
  }
});

@model(`${T}_word_refs`)
class WordRefModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() word?: string;

  @belongsTo(() => [WordRef.word, WordOwner.word])
  declare owner: Promise<WordOwnerModel | null>;
}
const WordRef = WordRefModel as typeof WordRefModel & ColumnsOf<WordRefModel>;

// A citext column is declared a text: that `AB` is `ab` to it is not in the declaration.
// @verifies REL-1, FR-001-06
describe.skipIf(skipIntegrationTests)('a relation to one row by a citext column', () => {
  it('finds the row for every reference to it, however each is written', async () => {
    DBModel.setConfig(CONFIGS.postgres);
    await dropTables(`${T}_word_refs`, `${T}_word_owner`);
    await DBModel.execute('CREATE EXTENSION IF NOT EXISTS citext');
    await DBModel.execute(`CREATE TABLE ${T}_word_owner (id INT PRIMARY KEY, word CITEXT)`);
    await DBModel.execute(`CREATE TABLE ${T}_word_refs (id INT PRIMARY KEY, word CITEXT)`);
    await DBModel.execute(`INSERT INTO ${T}_word_owner VALUES (1, 'ab')`);
    await DBModel.execute(`INSERT INTO ${T}_word_refs VALUES (1, 'ab'), (2, 'AB'), (3, 'no')`);
    try {
      const refs = await WordRef.find([], { order: WordRef.id.asc() });
      expect(await Promise.all(refs.map(async (r) => (await r.owner)?.id ?? null))).toEqual([1n, 1n, null]);
    } finally {
      await dropTables(`${T}_word_refs`, `${T}_word_owner`);
      await closeAllPools();
    }
  });
});

@model(`${T}_word_refs`)
class PricedWordModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() word?: string;
  @column.decimal() price?: string;

  @hasMany(() => [[PricedWord.word, WordPrice.word], [PricedWord.price, WordPrice.price]], { order: () => WordPrice.id.asc() })
  declare prices: Promise<WordPriceModel[]>;
}
const PricedWord = PricedWordModel as typeof PricedWordModel & ColumnsOf<PricedWordModel>;

@model(`${T}_worded`)
class WordPriceModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() word?: string;
  @column.decimal() price?: string;
}
const WordPrice = WordPriceModel as typeof WordPriceModel & ColumnsOf<WordPriceModel>;

// @verifies REL-1, REL-2, FR-001-06
describe.skipIf(skipIntegrationTests)('a relation of a text and a DECIMAL on MySQL, the text written in another way', () => {
  it.each(['utf8mb4 COLLATE utf8mb4_0900_ai_ci', 'utf8mb4 COLLATE utf8mb4_general_ci', 'latin1'])('finds the rows of both, and none of the next price, in %s', async (charset) => {
    DBModel.setConfig(CONFIGS.mysql);
    await dropTables(`${T}_word_refs`, `${T}_worded`);
    for (const table of ['word_refs', 'worded']) await DBModel.execute(`CREATE TABLE ${T}_${table} (id INT PRIMARY KEY, word VARCHAR(8) CHARACTER SET ${charset}, price DECIMAL(30,2))`);
    await DBModel.execute(`INSERT INTO ${T}_word_refs VALUES (1, 'ab', 12345678901234567.25), (2, 'cd', 1.50), (3, 'ab', 12345678901234567.26)`);
    await DBModel.execute(`INSERT INTO ${T}_worded VALUES (1, 'AB', 12345678901234567.25), (2, 'Ab', 12345678901234567.26), (3, 'CD', 1.50), (4, 'cd', 1.50), (5, 'cd', 2.50)`);
    try {
      const found = await Middleware.run(async () => {
        const words = await PricedWord.find([], { order: PricedWord.id.asc() });
        return Promise.all(words.map(async (w) => (await w.prices).map((p) => p.id)));
      });
      expect(found).toEqual([[1n], [3n, 4n], [2n]]);
    } finally {
      await dropTables(`${T}_word_refs`, `${T}_worded`);
      await closeAllPools();
    }
  });
});

@model(`${T}_seals`)
class SealModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() token?: Uint8Array | null;
  @column.text() word?: string;
}
const Seal = SealModel as typeof SealModel & ColumnsOf<SealModel>;

@model(`${T}_seal_uses`)
class SealUseModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() token?: Uint8Array | null;
  @column.text() word?: string;

  @belongsTo(() => [SealUse.token, Seal.token])
  declare seal: Promise<SealModel | null>;
  @belongsTo(() => [[SealUse.token, Seal.token], [SealUse.word, Seal.word]])
  declare worded: Promise<SealModel | null>;
}
const SealUse = SealUseModel as typeof SealUseModel & ColumnsOf<SealUseModel>;

// The declaration of a column of bytes does not say that it is one.
// @verifies REL-1, REL-2, FR-001-06
describe.skipIf(skipIntegrationTests)('a relation to one row by a column of bytes', () => {
  const TYPES = { sqlite: ['BLOB', 'TEXT COLLATE NOCASE', 'AB'], postgres: ['BYTEA', 'CHAR(4)', 'ab'], mysql: ['VARBINARY(8)', 'VARCHAR(8)', 'AB'] } as const;
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    it(`${dialect}: a key without a row is null, alone and beside a text that is written in another way`, async () => {
      DBModel.setConfig(CONFIGS[dialect]);
      const [bytes, text, other] = TYPES[dialect];
      await dropTables(`${T}_seal_uses`, `${T}_seals`);
      for (const table of ['seals', 'seal_uses']) await DBModel.execute(`CREATE TABLE ${T}_${table} (id INT PRIMARY KEY, token ${bytes}, word ${text})`);
      const [one, two, none] = [[0, 255], [97, 98], [65, 66]].map((b) => Uint8Array.from(b));
      try {
        await Middleware.run(async () => {
          await DBModel.transaction(async () => {
            await Seal.createMany([[1n, one, 'ab'], [2n, two, 'cd']].map(([id, token, word]) => [[Seal.id, id], [Seal.token, token], [Seal.word, word]]) as never);
            await SealUse.createMany([[1n, one, other], [2n, two, 'cd'], [3n, none, 'ab'], [4n, null, 'ab'], [5n, one, 'cd']].map(([id, token, word]) => [[SealUse.id, id], [SealUse.token, token], [SealUse.word, word]]) as never);
          });
          const uses = await SealUse.find([], { order: SealUse.id.asc() });
          expect(await Promise.all(uses.map(async (u) => (await u.seal)?.id ?? null))).toEqual([1n, 2n, null, null, 1n]);
          expect(await Promise.all(uses.map(async (u) => (await u.worded)?.id ?? null))).toEqual([1n, 2n, null, null, null]);
        });
      } finally {
        await dropTables(`${T}_seal_uses`, `${T}_seals`);
        await closeAllPools();
      }
    });
  }
});

@model(`${T}_titled`, { select: "id, owner_id, part, CONCAT(name, '!') AS title" })
class TitledModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() owner_id?: bigint;
  @column.bigint() part?: bigint;
  @column.text() title?: string;
}
const Titled = TitledModel as typeof TitledModel & ColumnsOf<TitledModel>;

@model(`${T}_titled_owner`)
class TitledOwnerModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() part?: bigint;

  @hasMany(() => [TitledOwner.id, Titled.owner_id], { order: () => Titled.id.desc(), limit: 1 })
  declare last: Promise<TitledModel[]>;
  @hasMany(() => [[TitledOwner.id, Titled.owner_id], [TitledOwner.part, Titled.part]], { order: () => Titled.id.desc(), limit: 1 })
  declare lastOfPart: Promise<TitledModel[]>;
}
const TitledOwner = TitledOwnerModel as typeof TitledOwnerModel & ColumnsOf<TitledOwnerModel>;

// @verifies REL-3, MODEL-2
describe.skipIf(skipIntegrationTests)('a relation with a limit to a model that selects an expression', () => {
  for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
    it(`${dialect}: is read by DBModel, and by the same statement in the generated code`, async () => {
      DBModel.setConfig(CONFIGS[dialect]);
      const [titled, owner] = [`${T}_titled`, `${T}_titled_owner`];
      await dropTables(titled, owner);
      await DBModel.execute(`CREATE TABLE ${owner} (id INT PRIMARY KEY, part INT)`);
      await DBModel.execute(`CREATE TABLE ${titled} (id INT PRIMARY KEY, owner_id INT, part INT, name VARCHAR(8))`);
      await DBModel.execute(`INSERT INTO ${owner} VALUES (1, 1), (2, 2)`);
      await DBModel.execute(`INSERT INTO ${titled} VALUES (1, 1, 1, 'a'), (2, 1, 2, 'b'), (3, 2, 2, 'c')`);
      const sent: string[] = [];
      const off = DBModel.use(DBModel.createMiddleware({
        execute: function (next, sql, params) {
          sent.push(sql);
          return next(sql, params);
        },
      }));
      try {
        await Middleware.run(async () => {
          const all = await TitledOwner.find([], { order: TitledOwner.id.asc() });
          expect(await Promise.all(all.map(async (o) => (await o.last).map((c) => c.title)))).toEqual([['b!'], ['c!']]);
          expect(await Promise.all(all.map(async (o) => (await o.lastOfPart).map((c) => c.title)))).toEqual([['a!'], ['c!']]);
        });
        const generated = getRelationMeta(TitledOwnerModel).map((relation) => {
          const { decl } = relationDeclOf(relation, () => TitledModel as never, dialect);
          return compileRelationOp(decl, (_table, name) => (name === 'title' ? 'TEXT' : 'BIGINT')).sql;
        });
        const holes = (sql: string): string => sql.replace(/\$\d+/g, '?');
        const texts = [generated.map(holes), sent.slice(1).map(holes)];
        // On MySQL DBModel has a parameter for each key.
        if (dialect === 'mysql') for (const sql of texts.flat()) expect(sql).toMatch(/^WITH ranked AS \(SELECT \*, ROW_NUMBER\(\) .*\) SELECT id, owner_id, part, CONCAT\(name, '!'\) AS title FROM ranked WHERE _lm_rn <= 1/);
        else expect(texts[0]).toEqual(texts[1]);
      } finally {
        off();
        await dropTables(titled, owner);
        await closeAllPools();
      }
    });
  }
});
