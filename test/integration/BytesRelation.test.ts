/**
 * A relation whose key is a column of bytes: every parent gets the rows of its own key, on every database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, closeAllPools, column, hasMany, hasOne, model } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const DIALECTS = { mysql: [mysqlConfig, 'VARBINARY(40)'], postgres: [pgConfig, 'BYTEA'], sqlite: [sqliteConfig, 'BLOB'] } as const;
/** 0xff and 0xfe are no UTF-8, and so are the same text; the third is the text of a JSON object. */
const KEYS = [Buffer.from([255]), Buffer.from([254]), Buffer.from('{"0":1}'), Buffer.from([1]), Buffer.from([1, 0])];

// @verifies SQL-2
describe.skipIf(skipIntegrationTests).each(Object.entries(DIALECTS))('a relation by bytes on %s', (dialect, [config, type]) => {
  const Base = DBModel.createDBBase(config);
  const [PARENTS, CHILDREN] = [`bytes_parents_${process.pid}`, `bytes_children_${process.pid}`];
  @model(CHILDREN)
  class ChildModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() tenant?: bigint;
    @column.passthrough() parent_key?: unknown;
    @belongsTo(() => [Child.parent_key, Parent.ref])
    declare parent: Promise<ParentModel | null>;
  }
  @model(PARENTS)
  class ParentModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() tenant?: bigint;
    @column.passthrough() ref?: unknown;
    @hasMany(() => [Parent.ref, Child.parent_key], { order: () => Child.id.asc() })
    declare children: Promise<ChildModel[]>;
    @hasMany(() => [Parent.ref, Child.parent_key], { order: () => Child.id.asc(), limit: 1 })
    declare first: Promise<ChildModel[]>;
    @hasMany(() => [[Parent.tenant, Child.tenant], [Parent.ref, Child.parent_key]], { order: () => Child.id.asc() })
    declare ofTenant: Promise<ChildModel[]>;
    @hasMany(() => [[Parent.tenant, Child.tenant], [Parent.ref, Child.parent_key]], { order: () => Child.id.asc(), limit: 1 })
    declare firstOfTenant: Promise<ChildModel[]>;
    @hasOne(() => [Parent.ref, Child.parent_key], { order: () => Child.id.asc() })
    declare one: Promise<ChildModel | null>;
  }
  const Parent = ParentModel.asModel();
  const Child = ChildModel.asModel();

  const run = (sql: string) => Base.transaction(() => Base.execute(sql));
  const drop = async () => {
    for (const table of [PARENTS, CHILDREN]) await run(`DROP TABLE IF EXISTS ${table}`);
  };
  beforeAll(async () => {
    await drop();
    await run(`CREATE TABLE ${PARENTS} (id BIGINT PRIMARY KEY, tenant BIGINT, ref ${type})`);
    await run(`CREATE TABLE ${CHILDREN} (id BIGINT PRIMARY KEY, tenant BIGINT, parent_key ${type})`);
    await Base.transaction(async () => {
      await Parent.createMany(KEYS.map((key, n) => [[Parent.id, BigInt(n)], [Parent.tenant, BigInt(n % 2)], [Parent.ref, key]] as never));
      // Two children of each key: one the library writes, and one of another tenant that SQL does
      await Child.createMany(KEYS.map((key, n) => [[Child.id, BigInt(n * 10)], [Child.tenant, BigInt(n % 2)], [Child.parent_key, new Uint8Array(key)]] as never));
      const literal = (key: Buffer) => (type === 'BYTEA' ? `'\\x${key.toString('hex')}'` : `X'${key.toString('hex')}'`);
      await Base.execute(`INSERT INTO ${CHILDREN} VALUES ${KEYS.map((key, n) => `(${n * 10 + 1}, ${(n + 1) % 2}, ${literal(key)})`).join(', ')}`);
    });
  });
  afterAll(async () => {
    await drop();
    await closeAllPools();
  });

  const ids = (rows: { id?: bigint }[]) => rows.map(({ id }) => Number(id));
  it.each([
    ['children', (n: number) => [n * 10, n * 10 + 1]],
    ['first', (n: number) => [n * 10]],
    ['ofTenant', (n: number) => [n * 10]],
    ['firstOfTenant', (n: number) => [n * 10]],
  ] as const)('hasMany: %s', async (relation, expected) => {
    const parents = await Parent.find([], { order: 'id' });
    expect(await Promise.all(parents.map(async (p) => ids(await p[relation])))).toEqual(KEYS.map((_, n) => expected(n)));
  });

  it('hasOne', async () => {
    const parents = await Parent.find([], { order: 'id' });
    expect(await Promise.all(parents.map(async (p) => Number((await p.one)?.id)))).toEqual(KEYS.map((_, n) => n * 10));
  });

  // SQLite keeps the texts an earlier version wrote for bytes as they are, beside the bytes written since
  it.each(dialect === 'sqlite' ? [0, 1, 2] : [])('the texts and the bytes of one key column, the text at %i', async (at) => {
    const [parents, children] = [`mixed_parents_${at}`, `mixed_children_${at}`];
    @model(children)
    class MixedChildModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.passthrough() parent_key?: unknown;
      @belongsTo(() => [MixedChild.parent_key, MixedParent.ref])
      declare parent: Promise<MixedParentModel | null>;
    }
    @model(parents)
    class MixedParentModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.passthrough() ref?: unknown;
      @hasMany(() => [MixedParent.ref, MixedChild.parent_key], { order: () => MixedChild.id.asc() })
      declare children: Promise<MixedChildModel[]>;
    }
    const [MixedParent, MixedChild] = [MixedParentModel.asModel(), MixedChildModel.asModel()];
    const keys = [0, 1, 2].map((n) => (n === at ? `'{"type":"Buffer","data":[${n}]}'` : `X'0${n}'`));
    for (const [table, name] of [[parents, 'ref'], [children, 'parent_key']]) {
      await run(`CREATE TABLE ${table} (id BIGINT PRIMARY KEY, ${name} BLOB)`);
      await run(`INSERT INTO ${table} VALUES ${keys.map((key, n) => `(${n}, ${key})`).join(', ')}`);
    }
    const found = await MixedParent.find([], { order: 'id' });
    expect(await Promise.all(found.map(async (p) => ids(await p.children)))).toEqual([[0], [1], [2]]);
    const kids = await MixedChild.find([], { order: 'id' });
    expect(await Promise.all(kids.map(async (c) => Number((await c.parent)?.id)))).toEqual([0, 1, 2]);
  });

  it('belongsTo', async () => {
    const children = await Child.find([], { order: 'id' });
    expect(await Promise.all(children.map(async (c) => Number((await c.parent)?.id)))).toEqual(KEYS.flatMap((_, n) => [n, n]));
  });
});
