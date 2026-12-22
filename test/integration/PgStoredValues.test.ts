/** What a PostgreSQL column is given is what it holds, one row or many at a time, whatever the time zone. */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, closeAllPools, column, hasMany, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { pgConfig, skipIntegrationTests } from '../helpers/setup';

const savedOptions = process.env.PGOPTIONS;
/** The time zone of every session opened from here on. */
const useTimezone = (zone: string) => { process.env.PGOPTIONS = `-c timezone=${zone}`; };

// Two instants of one second, and the hour New York repeats on 2026-11-01
const T = ['2024-06-01T03:00:00.000Z', '2024-06-01T03:00:00.250Z', '2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'].map((t) => new Date(t));

let poolSize = 5;
/** `max` differs per call, so that each zone has sessions of its own: pools are shared by configuration. */
function defineModels() {
  const Base = DBModel.createDBBase({ ...pgConfig, max: ++poolSize });

  @model('psv_event')
  class EventModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.datetime() plain?: Date;
    @column.datetime() zoned?: Date;
    @hasMany(() => [Event.zoned, Log.at], { order: () => Log.id.asc() })
    declare logs: Promise<LogModel[]>;
    @hasMany(() => [Event.zoned, Log.at], { limit: 3, order: () => Log.id.asc() })
    declare fewLogs: Promise<LogModel[]>;
    @hasMany(() => [[Event.id, Log.event], [Event.zoned, Log.at]])
    declare ownLogs: Promise<LogModel[]>;
    @hasMany(() => [[Event.id, Log.event], [Event.zoned, Log.at]], { limit: 3 })
    declare fewOwnLogs: Promise<LogModel[]>;
  }
  const Event = EventModel as typeof EventModel & ColumnsOf<EventModel>;

  @model('psv_log')
  class LogModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.number() event?: number;
    @column.datetime() at?: Date;
    @belongsTo(() => [[Log.event, Event.id], [Log.at, Event.zoned]])
    declare owner: Promise<EventModel | null>;
  }
  const Log = LogModel as typeof LogModel & ColumnsOf<LogModel>;

  // Logs through a QUERY named as the table it reads, and through a grouped one with a column of its own
  @model('psv_log')
  class RecentModel extends Base {
    static QUERY = sql`SELECT * FROM psv_log WHERE id >= ${0}`;
    @column.number({ primaryKey: true }) id?: number;
    @column.number() event?: number;
    @column.datetime() at?: Date;
  }
  const Recent = RecentModel as typeof RecentModel & ColumnsOf<RecentModel>;
  @model('psv_latest')
  class LatestModel extends Base {
    static QUERY = 'SELECT event, at AS seen, max(id) AS id FROM psv_log GROUP BY event, at';
    @column.number({ primaryKey: true }) id?: number;
    @column.number() event?: number;
    @column.datetime() seen?: Date;
  }
  const Latest = LatestModel as typeof LatestModel & ColumnsOf<LatestModel>;
  @model('psv_event')
  class QueriedModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.datetime() zoned?: Date;
    @hasMany(() => [[Queried.id, Recent.event], [Queried.zoned, Recent.at]])
    declare recent: Promise<RecentModel[]>;
    @hasMany(() => [[Queried.id, Recent.event], [Queried.zoned, Recent.at]], { limit: 3 })
    declare fewRecent: Promise<RecentModel[]>;
    @hasMany(() => [Queried.zoned, Recent.at], { limit: 3 })
    declare fewRecentByTime: Promise<RecentModel[]>;
    @hasMany(() => [[Queried.id, Latest.event], [Queried.zoned, Latest.seen]])
    declare latest: Promise<LatestModel[]>;
    @hasMany(() => [[Queried.id, Latest.event], [Queried.zoned, Latest.seen]], { limit: 3 })
    declare fewLatest: Promise<LatestModel[]>;
    @hasMany(() => [Queried.zoned, Latest.seen], { limit: 3 })
    declare fewLatestByTime: Promise<LatestModel[]>;
  }
  const Queried = QueriedModel as typeof QueriedModel & ColumnsOf<QueriedModel>;

  // An SQL word and a type of pg_catalog as table names
  @model('position')
  class PositionModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.datetime() at?: Date;
  }
  const Position = PositionModel as typeof PositionModel & ColumnsOf<PositionModel>;
  @model('point')
  class PointModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.datetime() at?: Date;
  }
  const Point = PointModel as typeof PointModel & ColumnsOf<PointModel>;

  @model('psv_value')
  class ValueModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.number() amount?: number;
    @column.stringArray() tags?: string[];
    @column.uuid() ref?: string;
    @column.number() parent?: number;
    @hasMany(() => [Value.id, Value.parent])
    declare children: Promise<ValueModel[]>;
  }
  const Value = ValueModel as typeof ValueModel & ColumnsOf<ValueModel>;
  return { Base, Event, Log, Position, Point, Value, Queried };
}

describe.skipIf(skipIntegrationTests)('PostgreSQL', () => {
  let admin: ReturnType<typeof defineModels>;
  const tables = ['psv_event', 'psv_log', 'psv_value', 'public.position', 'public.point'];
  const drop = async () => { for (const t of tables) await admin.Base.execute(`DROP TABLE IF EXISTS ${t}`); };
  beforeAll(async () => {
    useTimezone('UTC');
    admin = defineModels();
    await drop();
    await admin.Base.execute('CREATE TABLE psv_event (id int PRIMARY KEY, plain timestamp, zoned timestamptz)');
    await admin.Base.execute('CREATE TABLE psv_log (id int PRIMARY KEY, event int, at timestamptz)');
    await admin.Base.execute('CREATE TABLE psv_value (id bigint PRIMARY KEY, amount numeric, tags text[], ref uuid, parent bigint)');
    for (const t of ['position', 'point']) await admin.Base.execute(`CREATE TABLE public.${t} (id int PRIMARY KEY, at timestamptz)`);
  });
  beforeEach(() => admin.Base.execute(`TRUNCATE ${tables.join(', ')}`));
  afterAll(async () => {
    await drop();
    await closeAllPools();
    if (savedOptions === undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS = savedOptions;
  });

  describe.each(['UTC', 'Asia/Tokyo', 'America/New_York'])('a session in %s', (zone) => {
    let m: ReturnType<typeof defineModels>;
    beforeAll(async () => {
      useTimezone(zone);
      m = defineModels();
      expect((await m.Base.execute('SHOW timezone')).rows[0].TimeZone).toBe(zone);
    });

    it('every write stores the instant', async () => {
      const { Base, Event } = m;
      const at = (t: Date) => [[Event.plain, t], [Event.zoned, t]] as const;
      await Base.transaction(async () => {
        await Event.create([[Event.id, 1], ...at(T[1])]);
        await Event.createMany([[[Event.id, 2], ...at(T[1])], [[Event.id, 3], ...at(T[1])]]);
        await Event.createMany([4, 5].map((id) => [[Event.id, id], ...at(T[0])]));
        await Event.update([[Event.id, 4]], at(T[1]));
        await Event.updateMany([[[Event.id, 5], ...at(T[1])]], { keyColumns: Event.id });
      });
      const { rows } = await admin.Base.execute("SELECT plain::text AS plain, (zoned AT TIME ZONE 'UTC')::text AS zoned FROM psv_event");
      expect(rows).toEqual(Array(5).fill({ plain: '2024-06-01 03:00:00.25', zoned: '2024-06-01 03:00:00.25' }));
    });

    it.each(['plain', 'zoned'] as const)('a %s column is found by a Date', async (name) => {
      const { Base, Event } = m;
      const col = Event[name];
      await Base.transaction(() => Event.create([[Event.id, 1], [col, T[0]]]));
      await Base.transaction(() => Event.create([[Event.id, 2], [col, T[1]]]));
      await Base.transaction(() => Event.create([[Event.id, 3]]));
      const ids = async (cond: unknown) => (await Event.find([cond] as never, { order: 'id' })).map((e) => e.id);
      expect(await ids([col, T[0]])).toEqual([1]);
      expect(await ids([col, [T[0], T[1]]])).toEqual([1, 2]);
      expect(await ids([sql`${col} > ?`, T[0].toISOString()])).toEqual([2]);
      expect(await ids([col, null])).toEqual([3]);
      expect(await ids([col, undefined])).toEqual([]);
      await Base.transaction(() => Event.updateMany([[[col, T[1]], [Event.id, 20]]], { keyColumns: col }));
      expect(await ids([col, T[1]])).toEqual([20]);
    });

    it('relations keyed by a datetime tell its instants apart', async () => {
      const { Event } = m;
      await admin.Base.execute(`INSERT INTO psv_event (id, zoned) VALUES ${T.map((t, i) => `(${i}, '${t.toISOString()}')`).join(', ')}`);
      await admin.Base.execute(`INSERT INTO psv_log VALUES ${T.map((t, i) => `(${i}, ${i}, '${t.toISOString()}')`).join(', ')}`);
      const events = await Event.find([], { order: 'id' });
      for (const name of ['logs', 'fewLogs', 'ownLogs', 'fewOwnLogs'] as const) {
        expect(await Promise.all(events.map(async (e) => (await e[name]).map((l) => l.id)))).toEqual([[0], [1], [2], [3]]);
      }
      const queried = await m.Queried.find([], { order: 'id' });
      for (const name of ['recent', 'fewRecent', 'fewRecentByTime', 'latest', 'fewLatest', 'fewLatestByTime'] as const) {
        expect(await Promise.all(queried.map(async (e) => (await e[name] as { id?: number }[]).map((l) => l.id)))).toEqual([[0], [1], [2], [3]]);
      }
      const logs = await m.Log.find([], { order: 'id' });
      expect(await Promise.all(logs.map(async (l) => (await l.owner)?.id))).toEqual([0, 1, 2, 3]);
    });

    it('a batch goes into a table named as an SQL word or a type', async () => {
      for (const M of [m.Position, m.Point]) {
        await m.Base.transaction(async () => {
          await M.createMany([1, 2].map((id) => [[M.id, id], [M.at, T[0]]]));
          await M.updateMany([[[M.id, 2], [M.at, T[1]]]], { keyColumns: M.id });
        });
        expect((await M.find([[M.at, T[1]]])).map((r) => r.id)).toEqual([2]);
      }
    });
  });

  it('text array elements are kept as they are', async () => {
    const { Base, Value } = admin;
    const tags = ['', 'null', 'NULL', ' a ', 'b\tc\n', 'd,e', '{f}', '"g"', '\\'];
    await Base.transaction(async () => {
      await Value.create([[Value.id, 1], [Value.tags, tags]]);
      await Value.create([[Value.id, 2], [Value.tags, ['']]]);
      await Value.createMany([3, 4].map((id) => [[Value.id, id], [Value.tags, tags]]));
      await Value.update([[Value.id, 4]], [[Value.tags, ['null']]]);
    });
    expect((await Value.find([], { order: 'id' })).map((v) => v.tags)).toEqual([tags, [''], tags, ['null']]);
  });

  it('numbers past 32 bits, and fractions among integers, are batch-written and looked up', async () => {
    const { Base, Value } = admin;
    const big = 2 ** 40;
    await Base.transaction(async () => {
      await Value.createMany([
        [[Value.id, 1], [Value.amount, 1], [Value.parent, big]],
        [[Value.id, big], [Value.amount, 2.5], [Value.parent, 1]],
      ]);
      await Value.updateMany([[[Value.id, 1], [Value.amount, 3]], [[Value.id, big], [Value.amount, 0.5]]], { keyColumns: Value.id });
    });
    const found = await Value.findById({ values: [[1], [big]] }, { order: 'id' });
    expect(found.map((v) => [v.id, v.amount])).toEqual([[1, 3], [big, 0.5]]);
    expect(await Promise.all(found.map(async (v) => (await v.children).map((c) => c.id)))).toEqual([[big], [1]]);
  });

  it('a null in a condition is IS NULL, undefined is no row', async () => {
    const { Base, Value } = admin;
    await Base.transaction(() => Value.create([[Value.id, 1]]));
    expect(await Value.count([[Value.ref, null]])).toBe(1);
    expect(await Value.count([[Value.ref, undefined]] as never)).toBe(0);
    await Base.transaction(() => Value.delete([[Value.ref, undefined]] as never));
    expect(await Value.count([])).toBe(1);
  });

  it('a batch in which a column has no value at all writes NULL, whatever the type of the column', async () => {
    const { Base } = admin;
    @model('psv_value')
    class UntypedModel extends Base {
      @column.number({ primaryKey: true }) id?: number;
      @column.number() amount?: number;
      @column() tags?: string[];
      @column.number() parent?: number;
    }
    const Untyped = UntypedModel as typeof UntypedModel & ColumnsOf<UntypedModel>;
    const none = [[Untyped.amount, null], [Untyped.tags, null]] as const;
    await admin.Base.execute("INSERT INTO psv_value (id, amount, tags, parent) VALUES (3, 1, '{a}', 1), (4, 1, '{a}', 1)");
    await Base.transaction(async () => {
      await Untyped.createMany([1, 2].map((id) => [[Untyped.id, id], ...none]) as never);
      await Untyped.updateMany([[[Untyped.id, 3], ...none], [[Untyped.id, 4], [Untyped.amount, null], [Untyped.parent, 9]]] as never, { keyColumns: Untyped.id });
    });
    const { rows } = await Base.execute('SELECT id::int, amount, tags, parent::int FROM psv_value ORDER BY id');
    expect(rows).toEqual([
      { id: 1, amount: null, tags: null, parent: null }, { id: 2, amount: null, tags: null, parent: null },
      { id: 3, amount: null, tags: null, parent: 1 }, { id: 4, amount: null, tags: ['a'], parent: 9 },
    ]);
  });

  it('a deadlock is retried', async () => {
    const { Base, Value } = admin;
    await Base.transaction(() => Value.createMany([1, 2].map((id) => [[Value.id, id], [Value.amount, 0]])));
    let attempts = 0;
    const add = (...ids: number[]) => Base.transaction(async () => {
      attempts++;
      for (const id of ids) {
        await Base.execute('UPDATE psv_value SET amount = amount + 1 WHERE id = ?', [id]);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }, { retryDuration: 10 });
    await Promise.all([add(1, 2), add(2, 1)]);
    expect(attempts).toBeGreaterThan(2);
    expect((await Value.find([], { order: 'id' })).map((v) => v.amount)).toEqual([2, 2]);
  }, 20000);
});
