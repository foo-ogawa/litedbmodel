/**
 * `findById` takes the options of `find`, reads the QUERY of a query-based model, and keeps the text it has without them.
 *
 * Live PostgreSQL (:5433) and MySQL (:3307), and SQLite; tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { column, DBModel, model, sql, type SelectOptions } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const T = `fbi_${process.pid}`;

describe.skipIf(skipIntegrationTests).each(['postgres', 'mysql', 'sqlite'] as const)('findById on %s', (dialect) => {
  const Base = DBModel.createDBBase({ postgres: pgConfig, mysql: mysqlConfig, sqlite: { ...sqliteConfig, max: 1 } }[dialect]);

  /** The order and the group are those of its `find`. */
  @model(`${T}_owners`, { order: () => Owner.name.desc(), group: () => 'id, name' })
  class OwnerModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
  }
  const Owner = OwnerModel.asModel();

  @model(`${T}_items`)
  class ItemModel extends Base {
    @column.bigint({ primaryKey: true }) owner?: bigint;
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
  }
  const Item = ItemModel.asModel();

  @model(`${T}_items`, { filter: () => [[LiveItem.name, ['a', 'c']]] })
  class LiveItemModel extends Base {
    @column.bigint({ primaryKey: true }) owner?: bigint;
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
  }
  const LiveItem = LiveItemModel.asModel();

  /** There is a table of this name too, with other rows. */
  @model(`${T}_names`)
  class NameModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
    static QUERY = `SELECT id, name FROM ${T}_owners`;
  }
  const Name = NameModel.asModel();

  /** No table has this name. */
  @model(`${T}_slots`)
  class SlotModel extends Base {
    @column.bigint({ primaryKey: true }) owner?: bigint;
    @column.datetime({ primaryKey: true }) at?: string;
    @column.text() name?: string;
    static from(least: number) {
      return this.withQuery(sql`SELECT owner, at, name FROM ${sql.raw(`${T}_times`)} WHERE owner >= ${least}`);
    }
  }
  const Slot = SlotModel.asModel();

  const TABLES = ['owners', 'items', 'names', 'times'].map((t) => `${T}_${t}`);
  const drop = async () => { for (const table of TABLES) await Base.execute(`DROP TABLE IF EXISTS ${table}`); };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await Base.execute(`CREATE TABLE ${T}_owners (id BIGINT PRIMARY KEY, name VARCHAR(20))`);
    await Base.execute(`CREATE TABLE ${T}_items (owner BIGINT, id BIGINT, name VARCHAR(20), PRIMARY KEY (owner, id))`);
    await Base.execute(`CREATE TABLE ${T}_names (id BIGINT PRIMARY KEY, name VARCHAR(20))`);
    await Base.execute(`CREATE TABLE ${T}_times (owner BIGINT, at ${dialect === 'mysql' ? 'DATETIME' : 'TIMESTAMP'}, name VARCHAR(20))`);
    await Base.execute(`INSERT INTO ${T}_owners VALUES (1, 'ann'), (2, 'bob'), (3, 'cid')`);
    await Base.execute(`INSERT INTO ${T}_items VALUES (1, 1, 'a'), (1, 2, 'b'), (2, 1, 'c'), (3, 1, 'z')`);
    await Base.execute(`INSERT INTO ${T}_names VALUES (1, 'other'), (9, 'other')`);
    await Base.execute(`INSERT INTO ${T}_times VALUES (1, '2026-01-02 03:04:05', 'x'), (2, '2026-01-02 03:04:05', 'y')`);
  }));
  afterAll(() => Base.transaction(drop));

  /** The statements `run` sends. */
  const sent = async (run: () => Promise<unknown>): Promise<string[]> => {
    const statements: string[] = [];
    const Seen = Base.createMiddleware({
      execute(next, text, params) {
        statements.push(text);
        return next(text, params);
      },
    });
    const off = Base.use(Seen);
    try {
      await run();
    } finally {
      off();
    }
    return statements;
  };

  const ids = (keys: number[]) => ({ values: keys.map((k) => [k]) });
  const JOIN = `INNER JOIN ${T}_items i ON i.owner = ${T}_owners.id AND i.name <> ?`;

  it.each<[string, number[], SelectOptions, string[]]>([
    ['order', [2, 1], { order: 'id' }, ['1 ann', '2 bob']],
    ['limit and offset', [1, 2, 3], { order: 'id', limit: 1, offset: 1 }, ['2 bob']],
    ['limit 0', [1], { limit: 0 }, []],
    ['join, with a table that has the same columns', [1, 3], { join: JOIN, joinParams: ['z'], select: `${T}_owners.id, i.name`, order: 'i.name' }, ['1 a', '1 b']],
    ['group', [1, 2], { join: JOIN, joinParams: ['z'], select: `${T}_owners.id, MAX(i.name) AS name`, group: `${T}_owners.id`, order: `${T}_owners.id` }, ['1 b', '2 c']],
    ['tableName and join', [1, 3], { tableName: `${T}_owners o`, join: `INNER JOIN ${T}_times s ON s.owner = o.id`, select: 'o.id, s.name' }, ['1 x']],
    ['append', [1, 2], { order: 'id', append: 'LIMIT 1' }, ['1 ann']],
    ['cte', [1, 2], { cte: { name: 'recent', sql: `SELECT id, name FROM ${T}_owners WHERE id > ?`, params: [1] }, tableName: 'recent', order: 'id' }, ['2 bob']],
  ])('takes %s', async (_name, keys, options, rows) => {
    expect((await Owner.findById(ids(keys), options)).map((r) => `${r.id} ${r.name}`)).toEqual(rows);
  });

  it.each<[string, number[][], SelectOptions, string[]]>([
    ['order, limit and offset', [[1, 2], [2, 1], [3, 1]], { order: `name`, limit: 1, offset: 1 }, ['2 1 c']],
    ['a name for the table', [[1, 2], [2, 1]], { tableName: `${T}_items AS x`, order: 'x.owner' }, ['1 2 b', '2 1 c']],
    ['a join by the name of the table', [[1, 2], [2, 1]], { join: `INNER JOIN ${T}_owners o ON o.id = ${T}_items.owner AND o.name <> ?`, joinParams: ['zed'], select: `${T}_items.owner, ${T}_items.id, o.name`, order: `${T}_items.owner` }, ['1 2 ann', '2 1 bob']],
    ['a cte', [[1, 2], [2, 1]], { cte: { name: 'recent', sql: `SELECT owner, id, name FROM ${T}_items WHERE owner > ?`, params: [1] }, tableName: 'recent' }, ['2 1 c']],
  ])('takes %s, with a key of two columns', async (_name, values, options, rows) => {
    expect((await Item.findById({ values }, options)).map((r) => `${r.owner} ${r.id} ${r.name}`)).toEqual(rows);
  });

  it('applies the default filter beside the options, to the table of the model', async () => {
    const I = `${T}_items`;
    const joined = { join: `INNER JOIN ${T}_owners o ON o.id = ${I}.owner AND o.name <> ?`, joinParams: ['zed'], select: `${I}.owner, ${I}.id, ${I}.name`, order: `${I}.owner` };
    for (const options of [{ order: 'name' }, { order: 'name', tableName: `${I} AS x` }, joined]) {
      expect((await LiveItem.findById({ values: [[1, 1], [1, 2], [2, 1]] }, options)).map((r) => r.name)).toEqual(['a', 'c']);
    }
  });

  it('reads the QUERY of a query-based model, not a table of its name', async () => {
    expect((await Name.findById(ids([1, 2, 9]), { order: 'id' })).map((r) => `${r.id} ${r.name}`)).toEqual(['1 ann', '2 bob']);
    const At = Slot.from(2);
    expect((await At.findById({ values: [[1, '2026-01-02 03:04:05'], [2, '2026-01-02 03:04:05']] })).map((r) => r.name)).toEqual(['y']);
  });

  it('gives no other rows where the tableName is of two tables', async () => {
    // Which of the two has the key is not told: the database refuses it
    const two = `${T}_items AS x INNER JOIN ${T}_items AS y ON y.owner = x.owner`;
    await expect(Item.findById({ values: [[1, 2]] }, { tableName: two, select: 'x.name' })).rejects.toThrow(/ambiguous/i);
    await expect(Owner.findById(ids([1]), { tableName: `${T}_owners, ${T}_items` })).rejects.toThrow(/ambiguous/i);
    expect((await Owner.findById(ids([1]), { tableName: `${T}_owners, ${T}_times`, select: `${T}_times.name`, order: `${T}_times.name` })).map((r) => r.name)).toEqual(['x', 'y']);
  });

  if (dialect === 'mysql') {
    it.each(['FORCE INDEX (PRIMARY)', 'x USE INDEX (PRIMARY)', 'AS x IGNORE INDEX (PRIMARY)'])('takes a table with an index hint: %s', async (hint) => {
      expect((await Item.findById({ values: [[1, 2]] }, { tableName: `${T}_items ${hint}` })).map((r) => r.name)).toEqual(['b']);
      const join = `INNER JOIN ${T}_times s ON s.owner = ${hint.includes('x ') ? 'x' : `${T}_owners`}.id`;
      expect((await Owner.findById(ids([2]), { tableName: `${T}_owners ${hint}`, join, select: 's.name' })).map((r) => r.name)).toEqual(['y']);
    });
  }

  if (dialect === 'sqlite') {
    it('fails where the options ask for a lock, before a statement is sent: SQLite has none for a row', async () => {
      const statements = await sent(async () => {
        for (const options of [{ forUpdate: true }, { forShare: true }]) {
          await expect(Owner.findById(ids([1]), options)).rejects.toThrow('SQLite has no row locks');
        }
      });
      expect(statements).toEqual([]);
    });
  } else {
    it.each<[string, () => Promise<unknown>, string]>([
      ['forUpdate, from a write', () => Owner.findById(ids([1]), { forUpdate: true }), `UPDATE ${T}_owners SET name = 'ann' WHERE id = 1`],
      ['forUpdate, from a shared lock', () => Owner.findById(ids([1]), { forUpdate: true }), `SELECT id FROM ${T}_owners WHERE id = 1 FOR SHARE`],
      ['a find with forUpdate, from a write', () => Item.find([[Item.owner, 1], [Item.id, 2]], { forUpdate: true }), `UPDATE ${T}_items SET name = 'b' WHERE owner = 1 AND id = 2`],
      ['a find of two tables with forUpdate, from a write', () => Item.find([[`${T}_items.owner = ?`, 1], [`${T}_times.owner = ?`, 1]], { tableName: `${T}_items, ${T}_times`, select: `${T}_items.name`, forUpdate: true }), `UPDATE ${T}_items SET name = 'b' WHERE owner = 1 AND id = 2`],
      ['a FOR UPDATE in the QUERY, from a write', () => Name.withQuery(sql`SELECT id, name FROM ${sql.raw(`${T}_owners`)} WHERE id = ${1} FOR UPDATE`).findById(ids([1])), `UPDATE ${T}_owners SET name = 'ann' WHERE id = 1`],
      ['forShare, from a write', () => Owner.findById(ids([1]), { forShare: true }), `UPDATE ${T}_owners SET name = 'ann' WHERE id = 1`],
      ['forUpdate and a key of two columns, from a write', () => Item.findById({ values: [[1, 2]] }, { forUpdate: true }), `UPDATE ${T}_items SET name = 'b' WHERE owner = 1 AND id = 2`],
    ])('holds the row with %s of another connection, which waits until the transaction ends', async (_name, lock, statement) => {
      let end!: () => void;
      const ended = new Promise<void>((resolve) => { end = resolve; });
      let read!: () => void;
      const wasRead = new Promise<void>((resolve) => { read = resolve; });
      const first = Base.transaction(async () => {
        await lock();
        read();
        await ended;
      });
      await Promise.race([wasRead, first]);
      const second = Base.transaction(() => Base.execute(statement)).then(() => 'done');
      const waited = await Promise.race([second, new Promise((resolve) => { setTimeout(() => resolve('waits'), 200); })]);
      end();
      await first;
      expect(waited).toBe('waits');
      expect(await second).toBe('done');
    });

    it('fails where a lock is asked for and the rows are those of a query, before a statement is sent: the database would lock none', async () => {
      const recent = { cte: { name: 'recent', sql: `SELECT id, name FROM ${T}_owners`, params: [] } };
      const [ann] = await Name.find([[Name.id, 1]]);
      const statements = await sent(async () => {
        await expect(ann.reload(true)).rejects.toThrow('forUpdate and forShare lock the rows of a table');
        for (const lock of [{ forUpdate: true }, { forShare: true }]) {
          for (const read of [
            () => Name.findById(ids([1]), lock),
            () => Slot.from(1).findById({ values: [[1, '2026-01-02 03:04:05']] }, lock),
            () => Owner.findById(ids([1]), { ...lock, ...recent, tableName: 'recent AS r' }),
            () => Owner.findById(ids([1]), { ...lock, tableName: `(SELECT id, name FROM ${T}_owners) AS r` }),
            () => Name.find([[Name.id, 1]], lock),
            () => Name.findOne([[Name.id, 1]], lock),
            () => Owner.find([[Owner.id, 1]], { ...lock, ...recent, tableName: 'recent' }),
          ]) await expect(read()).rejects.toThrow('forUpdate and forShare lock the rows of a table');
        }
      });
      expect(statements).toEqual([]);
      // The table itself, beside a cte or named in place of the QUERY, is locked
      await Base.transaction(async () => {
        expect(await Owner.findById(ids([1]), { forUpdate: true, ...recent })).toHaveLength(1);
        expect(await Name.findById(ids([1]), { forUpdate: true, tableName: `${T}_owners` })).toHaveLength(1);
      });
    });

    it('holds no row without the options', async () => {
      await Base.transaction(async () => {
        await Owner.findById(ids([1]));
        const Other = DBModel.createDBBase({ ...(dialect === 'mysql' ? mysqlConfig : pgConfig), max: 1 });
        await Other.transaction(() => Other.execute(`SELECT id FROM ${T}_owners WHERE id = 1 FOR UPDATE NOWAIT`));
      });
    });
  }

  it('keeps its text without options', async () => {
    const [one, two, filtered] = await sent(async () => {
      await Owner.findById(ids([1, 2]));
      await Item.findById({ values: [[1, 2]] });
      await LiveItem.findById({ values: [[1, 2]] });
    });
    const where = { postgres: 'id = ANY(?::bigint[])', mysql: 'id IN (?, ?)', sqlite: 'id IN (?, ?)' }[dialect];
    expect(one).toBe(`SELECT * FROM ${T}_owners WHERE ${where}`);
    const pair = {
      postgres: `SELECT * FROM ${T}_items WHERE (owner, id) IN (SELECT * FROM UNNEST(?::bigint[], ?::bigint[]))`,
      mysql: `SELECT t.* FROM ${T}_items AS t JOIN (VALUES ROW(?, ?)) AS v(owner, id) ON t.owner = v.owner AND t.id = v.id`,
      sqlite: `WITH v(owner, id) AS (VALUES (?, ?)) SELECT t.* FROM ${T}_items AS t JOIN v ON t.owner = v.owner AND t.id = v.id`,
    }[dialect];
    expect(two).toBe(pair);
    expect(filtered.startsWith(`${pair} ${dialect === 'postgres' ? 'AND (name' : 'WHERE (t.name'} `)).toBe(true);
  });
});
