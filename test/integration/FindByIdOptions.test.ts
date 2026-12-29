/**
 * The options of a `findById` are those of a `find`: none is dropped. A model with a QUERY is read through it. Without
 * options the statement is what it was.
 * Live PostgreSQL (:5433) and MySQL (:3307), and SQLite; tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { column, DBModel, model, sql, type SelectOptions } from '../../src';
import { getSqlBuilder } from '../../src/drivers';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const T = `find_by_id_${process.pid}`;
const CONFIG = { postgres: pgConfig, mysql: mysqlConfig, sqlite: { ...sqliteConfig, max: 1 } };

describe.skipIf(skipIntegrationTests).each(['postgres', 'mysql', 'sqlite'] as const)('findById on %s', (dialect) => {
  const Base = DBModel.createDBBase(CONFIG[dialect]);

  @model(`${T}_owners`, { order: () => Owner.name.desc(), group: () => 'id, name' })
  class OwnerModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column() name?: string;
  }
  const Owner = OwnerModel.asModel();

  @model(`${T}_items`)
  class ItemModel extends Base {
    @column.bigint({ primaryKey: true }) owner?: bigint;
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column() name?: string;
  }
  const Item = ItemModel.asModel();

  @model(`${T}_items`, { filter: () => [[Live.name, ['a', 'c']]] })
  class LiveModel extends Base {
    @column.bigint({ primaryKey: true }) owner?: bigint;
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column() name?: string;
  }
  const Live = LiveModel.asModel();

  /** A table has this name, too, and other rows. */
  @model(`${T}_names`)
  class NameModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column() name?: string;
    static QUERY = `SELECT id, name FROM ${T}_owners`;
  }
  const Name = NameModel.asModel();

  /** No table has this name. */
  @model(`${T}_slots`)
  class SlotModel extends Base {
    @column.bigint({ primaryKey: true }) owner?: bigint;
    @column.datetime({ primaryKey: true }) at?: Date;
    @column() name?: string;
  }
  const Slot = SlotModel.asModel();

  const drop = async () => { for (const t of ['owners', 'items', 'names', 'times']) await Base.execute(`DROP TABLE IF EXISTS ${T}_${t}`); };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    for (const statement of [
      `CREATE TABLE ${T}_owners (id BIGINT PRIMARY KEY, name VARCHAR(20))`,
      `CREATE TABLE ${T}_items (owner BIGINT, id BIGINT, name VARCHAR(20), PRIMARY KEY (owner, id))`,
      `CREATE TABLE ${T}_names (id BIGINT PRIMARY KEY, name VARCHAR(20))`,
      `CREATE TABLE ${T}_times (owner BIGINT, at ${dialect === 'mysql' ? 'DATETIME' : 'TIMESTAMP'}, name VARCHAR(20))`,
      `INSERT INTO ${T}_owners VALUES (1, 'ann'), (2, 'bob'), (3, 'cid')`,
      `INSERT INTO ${T}_items VALUES (1, 1, 'a'), (1, 2, 'b'), (2, 1, 'c'), (3, 1, 'z')`,
      `INSERT INTO ${T}_names VALUES (1, 'other'), (9, 'other')`,
      `INSERT INTO ${T}_times VALUES (1, '2026-01-02 03:04:05', 'x'), (2, '2026-01-02 03:04:05', 'y')`,
    ]) await Base.execute(statement);
  }));
  afterAll(() => Base.transaction(drop));

  const keys = (...ids: number[]) => ({ values: ids.map((id) => [id]) });
  const ITEMS = `INNER JOIN ${T}_items i ON i.owner = ${T}_owners.id AND i.name <> ?`;
  const RECENT = { name: 'recent', sql: `SELECT * FROM ${T}_items WHERE owner > ?`, params: [1] };

  it.each<[string, () => Promise<object[]>, string[]]>([
    ['order', () => Owner.findById(keys(2, 1), { order: 'id' }), ['1 ann', '2 bob']],
    ['limit, offset', () => Owner.findById(keys(1, 2, 3), { order: 'id', limit: 1, offset: 1 }), ['2 bob']],
    ['join of a table with the same columns, joinParams, select', () => Owner.findById(keys(1, 3), { join: ITEMS, joinParams: ['z'], select: `${T}_owners.id, i.name`, order: 'i.name' }), ['1 a', '1 b']],
    ['group', () => Owner.findById(keys(1, 2), { join: ITEMS, joinParams: ['z'], select: `${T}_owners.id, MAX(i.name) AS name`, group: `${T}_owners.id`, order: `${T}_owners.id` }), ['1 b', '2 c']],
    ['tableName, join', () => Owner.findById(keys(1, 3), { tableName: `${T}_owners o`, join: `INNER JOIN ${T}_times s ON s.owner = o.id`, select: 'o.id, s.name' }), ['1 x']],
    ['append', () => Owner.findById(keys(1, 2), { order: 'id', append: 'LIMIT 1' }), ['1 ann']],
    ['cte', () => Owner.findById(keys(1, 2), { cte: { ...RECENT, sql: `SELECT id, name FROM ${T}_owners WHERE id > ?` }, tableName: 'recent' }), ['2 bob']],
    ['limit, offset of two columns', () => Item.findById({ values: [[1, 2], [2, 1], [3, 1]] }, { order: 'name', limit: 1, offset: 1 }), ['2 1 c']],
    ['tableName of two columns', () => Item.findById({ values: [[1, 2], [2, 1]] }, { tableName: `${T}_items AS x`, order: 'x.owner' }), ['1 2 b', '2 1 c']],
    ['join of two columns', () => Item.findById({ values: [[1, 2], [2, 1]] }, { join: `INNER JOIN ${T}_owners o ON o.id = ${T}_items.owner AND o.name <> ?`, joinParams: ['zed'], select: `${T}_items.owner, ${T}_items.id, o.name`, order: `${T}_items.owner` }), ['1 2 ann', '2 1 bob']],
    ['cte of two columns', () => Item.findById({ values: [[1, 2], [2, 1]] }, { cte: RECENT, tableName: 'recent' }), ['2 1 c']],
    ['the default filter, beside options', () => Live.findById({ values: [[1, 1], [1, 2], [2, 1]] }, { order: 'name', limit: 5 }), ['1 1 a', '2 1 c']],
    ['a QUERY', () => Name.findById(keys(1, 2, 9), { order: 'id' }), ['1 ann', '2 bob']],
    ['a QUERY with a value, of two columns', () => Slot.withQuery(sql`SELECT * FROM ${sql.raw(`${T}_times`)} WHERE owner >= ${2}`).findById({ values: [[1, '2026-01-02 03:04:05'], [2, '2026-01-02 03:04:05']] }, { select: 'owner, name' }), ['2 y']],
  ])('%s', async (_name, read, rows) => {
    const shown = (row: { owner?: unknown; id?: unknown; name?: unknown }) => [row.owner, row.id, row.name].filter((v) => v !== undefined && v !== null).join(' ');
    expect((await read()).map(shown)).toEqual(rows);
  });

  if (dialect === 'sqlite') {
    it('refuses forUpdate: SQLite has no lock of a row', async () => {
      await expect(Owner.findById(keys(1), { forUpdate: true })).rejects.toThrow('SQLite has no row locks');
    });
  } else {
    it('refuses forUpdate where a query is read: the rows of its table would not be locked', async () => {
      const refused = 'forUpdate locks the rows of a table';
      const found = await Name.findOne([[Name.id, 1]]);
      await expect(found!.reload(true)).rejects.toThrow(refused);
      await expect(Name.find([[Name.id, 1]], { forUpdate: true })).rejects.toThrow(refused);
      await expect(Name.findOne([[Name.id, 1]], { forUpdate: true })).rejects.toThrow(refused);
      await expect(Owner.find([], { forUpdate: true, cte: { name: 'recent', sql: `SELECT id, name FROM ${T}_owners`, params: [] }, tableName: 'recent' })).rejects.toThrow(refused);
      const cte = { ...RECENT, sql: `SELECT id, name FROM ${T}_owners WHERE id > ?` };
      await expect(Name.findById(keys(1), { forUpdate: true })).rejects.toThrow(refused);
      await expect(Owner.findById(keys(2), { forUpdate: true, cte, tableName: 'recent r' })).rejects.toThrow(refused);
      await expect(Owner.findById(keys(2), { forUpdate: true, tableName: `(SELECT id, name FROM ${T}_owners) AS r` })).rejects.toThrow(refused);
      await Base.transaction(async () => {
        expect(await Owner.findById(keys(2), { forUpdate: true, cte })).toHaveLength(1);
        expect(await Name.findById(keys(2), { forUpdate: true, tableName: `${T}_owners` })).toHaveLength(1);
      });
    });

    /** Whether `statement` of another connection waits for the transaction `read` ran in. */
    const waits = async (read: () => Promise<unknown>, statement: string): Promise<boolean> => {
      let commit!: () => void;
      const committed = new Promise<void>((resolve) => { commit = resolve; });
      let first!: Promise<unknown>;
      await new Promise<void>((resolve, reject) => {
        first = Base.transaction(async () => {
          await read();
          resolve();
          await committed;
        });
        first.catch(reject);
      });
      let done = false;
      const second = Base.transaction(() => Base.execute(statement)).then(() => { done = true; });
      await Promise.race([second, new Promise((resolve) => { setTimeout(resolve, 200); })]);
      const waited = !done;
      commit();
      await Promise.all([first, second]);
      return waited;
    };

    it('locks the rows with forUpdate until the transaction ends', async () => {
      const options: SelectOptions = { forUpdate: true };
      const write = `UPDATE ${T}_owners SET name = 'ann' WHERE id = 1`;
      expect(await waits(() => Owner.findById(keys(1), options), write)).toBe(true);
      expect(await waits(() => Item.findById({ values: [[1, 2]] }, options), `UPDATE ${T}_items SET name = 'b' WHERE owner = 1 AND id = 2`)).toBe(true);
      expect(await waits(() => Owner.findById(keys(1)), write)).toBe(false);
      expect(await waits(() => Item.find([[Item.owner, 1]], options), `UPDATE ${T}_items SET name = 'b' WHERE owner = 1 AND id = 2`)).toBe(true);
      const Locking = Name.withQuery(sql`SELECT id, name FROM ${sql.raw(`${T}_owners`)} WHERE id = ${1} FOR UPDATE`);
      expect(await waits(() => Locking.find([]), write)).toBe(true);
    });
  }

  if (dialect === 'mysql') {
    it('reads by an index the tableName names', async () => {
      for (const hint of ['FORCE INDEX (PRIMARY)', 'AS x USE INDEX (PRIMARY)']) {
        expect(await Item.findById({ values: [[1, 2], [2, 1]] }, { tableName: `${T}_items ${hint}` })).toHaveLength(2);
        expect(await Owner.findById(keys(1), { tableName: `${T}_owners ${hint}`, join: `INNER JOIN ${T}_times s ON s.owner = 1`, select: 's.name' })).toHaveLength(1);
      }
    });
  }

  it('is the statement it was, without options', async () => {
    const statements: string[] = [];
    const off = Base.use(Base.createMiddleware({
      execute(next, text, params) {
        statements.push(text);
        return next(text, params);
      },
    }));
    await Item.findById({ values: [[1, 2]] });
    await Item.findById({ values: [[1, 2]] }, { select: 'name', order: 'owner' });
    off();
    const [from, tail] = {
      postgres: [`FROM ${T}_items WHERE (owner, id) IN (SELECT * FROM UNNEST(?::bigint[], ?::bigint[]))`, '*'],
      mysql: [`FROM ${T}_items AS t JOIN (VALUES ROW(?, ?)) AS v(_v0, _v1) ON t.owner = v._v0 AND t.id = v._v1`, 't.*'],
      sqlite: [`FROM ${T}_items AS t JOIN v ON t.owner = v._v0 AND t.id = v._v1`, 't.*'],
    }[dialect];
    const head = dialect === 'sqlite' ? 'WITH v(_v0, _v1) AS (VALUES (?, ?)) ' : '';
    expect(statements).toEqual([`${head}SELECT ${tail} ${from}`, `${head}SELECT name ${from} ORDER BY owner`]);

    // The builders, which `litedbmodel/drivers` exports, still write it
    const built = getSqlBuilder(dialect).buildFindByPkeys({
      tableName: `${T}_items`, pkeyColumns: ['owner', 'id'], pkeyValues: [[1, 2]], selectColumn: '*', sqlCastMap: new Map([['owner', 'bigint'], ['id', 'bigint']]),
      filter: (params) => { params.push('a'); return ' AND (name = ?)'; },
    });
    expect(built).toEqual({ sql: `${statements[0]} AND (name = ?)`, params: dialect === 'postgres' ? [[1], [2], 'a'] : [1, 2, 'a'] });
  });
});
