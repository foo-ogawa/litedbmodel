/**
 * A `@column.datetime()` value means the same instant whichever way it is written or looked up, whether the
 * column is a `timestamp` or a `timestamptz`, and whatever the session's time zone is (PostgreSQL).
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, closeAllPools, column, hasMany, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { pgConfig } from '../helpers/setup';

// `options` of every connection pg opens from here on: the session's time zone and plan mode.
const savedOptions = process.env.PGOPTIONS;
function useSession(timezone: string, extra = ''): void {
  process.env.PGOPTIONS = `-c timezone=${timezone}${extra}`;
}

const ISO = '2024-06-01T03:00:00.000Z';
const LATER = '2024-06-01T04:30:00.000Z';

function defineModels() {
  const Base = DBModel.createDBBase({ ...pgConfig, driver: 'postgres' });

  @model('dtz_event')
  class EventModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.datetime() plain?: string;
    @column.datetime() zoned?: string;
  }
  const Event = EventModel as typeof EventModel & ColumnsOf<EventModel>;

  @model('dtz_slot')
  class SlotModel extends Base {
    @column.bigint({ primaryKey: true }) room?: bigint;
    @column.datetime({ primaryKey: true }) at?: string;
    @column.text() label?: string;
    @hasMany(() => [[Slot.room, Note.room], [Slot.at, Note.at]], { order: () => Note.id.asc() })
    declare notes: Promise<NoteModel[]>;
    @hasMany(() => [[Slot.room, Note.room], [Slot.at, Note.at]], { limit: 5, order: () => Note.id.asc() })
    declare fewNotes: Promise<NoteModel[]>;
    @hasMany(() => [Slot.at, Note.at], { order: () => Note.id.asc() })
    declare sameTime: Promise<NoteModel[]>;
    @hasMany(() => [Slot.at, Note.at], { limit: 5, order: () => Note.id.asc() })
    declare fewSameTime: Promise<NoteModel[]>;
  }
  const Slot = SlotModel as typeof SlotModel & ColumnsOf<SlotModel>;

  @model('dtz_note')
  class NoteModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() room?: bigint;
    @column.datetime() at?: string;
    @belongsTo(() => [[Note.room, Slot.room], [Note.at, Slot.at]])
    declare slot: Promise<SlotModel | null>;
  }
  const Note = NoteModel as typeof NoteModel & ColumnsOf<NoteModel>;

  // Notes through a QUERY, named as the table it reads and as no table; `half` is a column of the QUERY only
  @model('dtz_note')
  class SameNameModel extends Base {
    static QUERY = sql`SELECT id, room, at, at AS half FROM dtz_note WHERE id > ${0}`;
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() room?: bigint;
    @column.datetime() at?: string;
    @column.datetime() half?: string;
  }
  const SameName = SameNameModel as typeof SameNameModel & ColumnsOf<SameNameModel>;
  @model('dtz_view')
  class ViewModel extends Base {
    static QUERY = 'SELECT room, at AS half, max(id) AS id FROM dtz_note GROUP BY room, at';
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.bigint() room?: bigint;
    @column.datetime() half?: string;
  }
  const View = ViewModel as typeof ViewModel & ColumnsOf<ViewModel>;
  @model('dtz_slot')
  class QuerySlotModel extends Base {
    @column.bigint({ primaryKey: true }) room?: bigint;
    @column.datetime({ primaryKey: true }) at?: string;
    @column.text() label?: string;
    @hasMany(() => [[QuerySlot.room, SameName.room], [QuerySlot.at, SameName.half]])
    declare same: Promise<SameNameModel[]>;
    @hasMany(() => [[QuerySlot.room, SameName.room], [QuerySlot.at, SameName.half]], { limit: 5 })
    declare fewSame: Promise<SameNameModel[]>;
    @hasMany(() => [QuerySlot.at, SameName.half], { limit: 5 })
    declare fewSameByTime: Promise<SameNameModel[]>;
    @hasMany(() => [[QuerySlot.room, View.room], [QuerySlot.at, View.half]])
    declare view: Promise<ViewModel[]>;
    @hasMany(() => [[QuerySlot.room, View.room], [QuerySlot.at, View.half]], { limit: 5 })
    declare fewView: Promise<ViewModel[]>;
    @hasMany(() => [QuerySlot.at, View.half], { limit: 5 })
    declare fewViewByTime: Promise<ViewModel[]>;
  }
  const QuerySlot = QuerySlotModel as typeof QuerySlotModel & ColumnsOf<QuerySlotModel>;

  @model('dtz_days')
  class DaysModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.datetimeArray() plain?: (string | null)[];
    @column.datetimeArray() zoned?: (string | null)[];
    @column.datetimeArray() mixedCase?: (string | null)[];
    @column.datetimeArray('"Quoted"') quoted?: (string | null)[];
  }
  const Days = DaysModel as typeof DaysModel & ColumnsOf<DaysModel>;

  // Tables whose unquoted names PostgreSQL reads as built-in types or as SQL syntax
  @model('point')
  class PointModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.datetime() at?: string;
  }
  const Point = PointModel as typeof PointModel & ColumnsOf<PointModel>;
  @model('dtz_s.date')
  class DateModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.datetime() at?: string;
  }
  @model('position')
  class PositionModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.datetime() at?: string;
  }
  const Position = PositionModel as typeof PositionModel & ColumnsOf<PositionModel>;
  const QualifiedDate = DateModel as typeof DateModel & ColumnsOf<DateModel>;

  return { Base, Event, Slot, Note, Point, Position, QualifiedDate, QuerySlot, Days };
}

/** The stored values as UTC wall-clock text, whatever the session's time zone. */
const STORED = `SELECT id, plain::text AS plain, (zoned AT TIME ZONE 'UTC')::text AS zoned FROM dtz_event ORDER BY id`;

let admin: ReturnType<typeof defineModels>;
beforeAll(async () => {
  useSession('UTC');
  admin = defineModels();
  await admin.Base.execute('DROP SCHEMA IF EXISTS dtz_s CASCADE');
  for (const t of ['dtz_event', 'dtz_slot', 'dtz_note', 'dtz_days', 'public.point', 'position']) await admin.Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await admin.Base.execute('CREATE TABLE dtz_event (id int PRIMARY KEY, plain timestamp, zoned timestamptz)');
  await admin.Base.execute('CREATE TABLE dtz_slot (room int, at timestamptz, label text, PRIMARY KEY (room, at))');
  await admin.Base.execute('CREATE TABLE dtz_note (id int PRIMARY KEY, room int, at timestamptz)');
  // A NOT NULL domain, a dropped and a generated column beside the arrays
  await admin.Base.execute('DROP DOMAIN IF EXISTS dtz_required');
  await admin.Base.execute('CREATE DOMAIN dtz_required AS int NOT NULL DEFAULT 1');
  await admin.Base.execute('CREATE TABLE dtz_days (id int PRIMARY KEY, gone int, plain timestamp[], zoned timestamptz[], mixedCase timestamptz[], "Quoted" timestamptz[], need dtz_required, twice int GENERATED ALWAYS AS (id * 2) STORED)');
  await admin.Base.execute('ALTER TABLE dtz_days DROP COLUMN gone');
  await admin.Base.execute('CREATE TABLE public.point (id int PRIMARY KEY, at timestamptz)');
  await admin.Base.execute('CREATE TABLE position (id int PRIMARY KEY, at timestamptz)');
  await admin.Base.execute('CREATE SCHEMA dtz_s');
  await admin.Base.execute('CREATE TABLE dtz_s.date (id int PRIMARY KEY, at timestamptz)');
});
beforeEach(async () => {
  for (const t of ['dtz_event', 'dtz_slot', 'dtz_note', 'dtz_days', 'public.point', 'position', 'dtz_s.date']) await admin.Base.execute(`TRUNCATE ${t}`);
});
afterAll(async () => {
  await admin.Base.execute('DROP SCHEMA IF EXISTS dtz_s CASCADE');
  for (const t of ['dtz_event', 'dtz_slot', 'dtz_note', 'dtz_days', 'public.point', 'position']) await admin.Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await closeAllPools();
  if (savedOptions === undefined) delete process.env.PGOPTIONS;
  else process.env.PGOPTIONS = savedOptions;
});

// @verifies COL-6, COND-12, SQL-2
describe.each(['UTC', 'Asia/Tokyo', 'America/New_York'])('session time zone %s', (timezone) => {
  let m: ReturnType<typeof defineModels>;
  beforeAll(() => {
    useSession(timezone);
    m = defineModels();
  });

  it('create, createMany, update and updateMany store the same instant', async () => {
    const { Base, Event } = m;
    const values = [[Event.plain, new Date(ISO)], [Event.zoned, new Date(ISO)]] as const;
    await Base.transaction(async () => {
      await Event.create([[Event.id, 1], ...values] as never);
      await Event.createMany([2, 3].map((id) => [[Event.id, id], ...values]) as never);
      await Event.createMany([4, 5, 6].map((id) => [[Event.id, id]]) as never);
      await Event.update([[Event.id, 4]] as never, values as never);
      await Event.updateMany([5, 6].map((id) => [[Event.id, id], ...values]) as never, { keyColumns: Event.id } as never);
    });
    const { rows } = await admin.Base.execute(STORED);
    expect(rows.map((r) => [r.plain, r.zoned])).toEqual(Array(6).fill(['2024-06-01 03:00:00', '2024-06-01 03:00:00']));
  });

  it.each(['plain', 'zoned'] as const)('every condition on a %s column finds the row it was written with', async (name) => {
    const { Base, Event } = m;
    const col = Event[name];
    await Base.transaction(async () => {
      await Event.create([[Event.id, 1], [col, new Date(ISO)]] as never);
      await Event.create([[Event.id, 2], [col, new Date(LATER)]] as never);
      await Event.create([[Event.id, 3]] as never);
    });
    const idsOf = async (conds: unknown[]) => (await Event.find(conds as never, { order: 'id' })).map((r) => r.id);
    expect(await idsOf([[col, new Date(ISO)]])).toEqual([1n]);
    expect(await idsOf([[col, ISO]])).toEqual([1n]);
    expect(await idsOf([[col, [new Date(ISO), new Date(LATER)]]])).toEqual([1n, 2n]);
    expect(await idsOf([[sql`${col} >= ?`, LATER]])).toEqual([2n]);
    expect(await idsOf([[col, null]])).toEqual([3n]);
    expect(await idsOf([[col, undefined]])).toEqual([]);
    // What was read finds its own row again
    const [read] = await Event.find([[Event.id, 1]] as never);
    expect(await idsOf([[col, read[name]]])).toEqual([1n]);
    // As the key of an updateMany
    await Base.transaction(() => Event.updateMany(
      [[[col, new Date(LATER)], [Event.id, 20]]] as never,
      { keyColumns: col } as never,
    ));
    expect(await idsOf([[col, new Date(LATER)]])).toEqual([20n]);
  });

  it('a composite key with a datetime finds its row', async () => {
    const { Base, Slot } = m;
    await Base.transaction(() => Slot.createMany([
      [[Slot.room, 1], [Slot.at, new Date(ISO)], [Slot.label, 'a']],
      [[Slot.room, 1], [Slot.at, new Date(LATER)], [Slot.label, 'b']],
    ] as never));
    const found = await Slot.findById({ values: [[1, ISO]] });
    expect(found.map((s) => s.label)).toEqual(['a']);
    const byTuple = await Slot.find([[[Slot.room, Slot.at], [[1, LATER]]]] as never);
    expect(byTuple.map((s) => s.label)).toEqual(['b']);
  });

  it('a table named as a built-in type or an SQL word takes batches', async () => {
    for (const M of [m.Point, m.Position, m.QualifiedDate]) {
      await m.Base.transaction(async () => {
        await M.createMany([1, 2].map((id) => [[M.id, id], [M.at, new Date(ISO)]]) as never);
        await M.updateMany([[[M.id, 2], [M.at, new Date(LATER)]]] as never, { keyColumns: M.id } as never);
      });
      expect((await M.find([[M.at, new Date(ISO)]] as never)).map((r) => r.id)).toEqual([1n]);
      expect((await M.find([[M.at, new Date(LATER)]] as never)).map((r) => r.id)).toEqual([2n]);
    }
  });
});

// @verifies COL-6, COL-8
it.each(['UTC', 'Asia/Tokyo', 'America/New_York'])('datetime arrays hold the same instants written one row or many at a time (%s)', async (timezone) => {
  useSession(timezone);
  const { Base, Days } = defineModels();
  const list = [ISO, null, LATER, '2026-11-01T06:30:00.250Z', '9999-12-31T23:59:59.999Z'];
  const both = (value: unknown) => [[Days.plain, value], [Days.zoned, value], [Days.mixedCase, value], [Days.quoted, value]];
  await Base.transaction(async () => {
    await Days.create([[Days.id, 1], ...both(list)] as never);
    await Days.createMany([[[Days.id, 2], ...both(list)], [[Days.id, 3], ...both(null)], [[Days.id, 4], ...both([])]] as never);
    await Days.createMany([5, 6].map((id) => [[Days.id, id]]) as never);
    await Days.updateMany([[[Days.id, 5], ...both(list)], [[Days.id, 6], ...both([])]] as never, { keyColumns: Days.id } as never);
  });
  const { rows } = await admin.Base.execute('SELECT id, plain::text AS plain, zoned::text AS zoned, (mixedCase IS NOT DISTINCT FROM zoned AND "Quoted" IS NOT DISTINCT FROM zoned) AS same FROM dtz_days ORDER BY id');
  const [one, , empty] = [rows[0], rows[2], rows[3]];
  expect(one.plain).toBe('{"2024-06-01 03:00:00",NULL,"2024-06-01 04:30:00","2026-11-01 06:30:00.25","9999-12-31 23:59:59.999"}');
  expect(one.zoned).toBe('{"2024-06-01 03:00:00+00",NULL,"2024-06-01 04:30:00+00","2026-11-01 06:30:00.25+00","9999-12-31 23:59:59.999+00"}');
  expect(empty).toMatchObject({ plain: '{}', zoned: '{}' });
  expect(rows.map((r) => r.same)).toEqual(Array(6).fill(true));
  expect(rows[1]).toMatchObject({ plain: one.plain, zoned: one.zoned });
  expect(rows[2]).toMatchObject({ plain: null, zoned: null });
  expect(rows[4]).toMatchObject({ plain: one.plain, zoned: one.zoned });
  expect(rows[5]).toMatchObject({ plain: '{}', zoned: '{}' });
  // A `datetime[]` is read as its texts, as a `datetime()` column is: never a shifted `Date`.
  const [read] = await Days.find([[Days.id, 1]] as never);
  expect(read.plain).toEqual(['2024-06-01 03:00:00', null, '2024-06-01 04:30:00', '2026-11-01 06:30:00.25', '9999-12-31 23:59:59.999']);
  const instant = (x: string | null) => (x === null ? null : new Date(x.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')).toISOString());
  // The last is past the year 9999 in a session east of UTC, which a `Date` text cannot hold.
  expect(read.zoned!.slice(0, 4).map(instant)).toEqual(['2024-06-01T03:00:00.000Z', null, '2024-06-01T04:30:00.000Z', '2026-11-01T06:30:00.250Z']);
  expect(read.zoned![4]).toMatch(/^(9999-12-31 |10000-01-01 )/);
  // A `timestamptz` element is the text a column of one is, with the offset of the session.
  const { rows: text } = await Base.execute('SELECT zoned[1]::text AS z FROM dtz_days WHERE id = 1');
  expect(read.zoned![0]).toBe(text[0].z);
});

// @verifies REL-1-1, COND-12
describe('relations keyed by a datetime', () => {
  it('tell apart the two readings of a repeated local hour', async () => {
    useSession('America/New_York');
    const { Slot, Note, QuerySlot } = defineModels();
    // 01:30 happens twice on 2026-11-01: at -04 (05:30Z) and, an hour later, at -05 (06:30Z)
    const both = ['2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z'];
    await admin.Base.execute("INSERT INTO dtz_slot VALUES (1, ?, 'first'), (1, ?, 'second')", both);
    await admin.Base.execute('INSERT INTO dtz_note VALUES (1, 1, ?), (2, 1, ?)', both);
    for (const [label, id] of [['first', 1n], ['second', 2n]] as const) {
      const [slot] = await Slot.find([[Slot.label, label]] as never);
      const ids = async (notes: Promise<{ id?: bigint }[]>) => (await notes).map((n) => n.id);
      expect(await ids(slot.notes)).toEqual([id]);
      expect(await ids(slot.fewNotes)).toEqual([id]);
      expect(await ids(slot.sameTime)).toEqual([id]);
      expect(await ids(slot.fewSameTime)).toEqual([id]);
      const [note] = await Note.find([[Note.id, id]] as never);
      expect((await note.slot)?.label).toBe(label);
    }
    const slots = await QuerySlot.find([], { order: 'at' });
    for (const name of ['same', 'fewSame', 'fewSameByTime', 'view', 'fewView', 'fewViewByTime'] as const) {
      expect(await Promise.all(slots.map(async (s) => (await s[name] as { id?: bigint }[]).map((r) => r.id)))).toEqual([[1n], [2n]]);
    }
  });
});

// @verifies SQL-2
describe('a role that may only INSERT', () => {
  const role = 'dtz_insert_only';
  it('can createMany, also under a generic plan', async () => {
    await admin.Base.execute(`DROP ROLE IF EXISTS ${role}`);
    await admin.Base.execute(`CREATE ROLE ${role} LOGIN PASSWORD 'pw'`);
    try {
      await admin.Base.execute(`GRANT INSERT ON dtz_event TO ${role}`);
      useSession('Asia/Tokyo', ' -c plan_cache_mode=force_generic_plan');
      const Base = DBModel.createDBBase({ ...pgConfig, driver: 'postgres', user: role, password: 'pw' });
      @model('dtz_event')
      class EventModel extends Base {
        @column.bigint({ primaryKey: true }) id?: bigint;
        @column.datetime() zoned?: string;
      }
      const Event = EventModel as typeof EventModel & ColumnsOf<EventModel>;
      await Base.transaction(() => Event.createMany([1, 2].map((id) => [[Event.id, id], [Event.zoned, new Date(ISO)]]) as never));
      const { rows } = await admin.Base.execute(STORED);
      expect(rows.map((r) => r.zoned)).toEqual(['2024-06-01 03:00:00', '2024-06-01 03:00:00']);
    } finally {
      await admin.Base.execute(`REVOKE ALL ON dtz_event FROM ${role}`);
      await admin.Base.execute(`DROP ROLE ${role}`);
    }
  });
});
