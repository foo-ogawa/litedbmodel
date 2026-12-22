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
    @column.number({ primaryKey: true }) id?: number;
    @column.datetime() plain?: string;
    @column.datetime() zoned?: string;
  }
  const Event = EventModel as typeof EventModel & ColumnsOf<EventModel>;

  @model('dtz_slot')
  class SlotModel extends Base {
    @column.number({ primaryKey: true }) room?: number;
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
    @column.number({ primaryKey: true }) id?: number;
    @column.number() room?: number;
    @column.datetime() at?: string;
    @belongsTo(() => [[Note.room, Slot.room], [Note.at, Slot.at]])
    declare slot: Promise<SlotModel | null>;
  }
  const Note = NoteModel as typeof NoteModel & ColumnsOf<NoteModel>;

  // Tables whose unquoted names PostgreSQL reads as built-in types or as SQL syntax
  @model('point')
  class PointModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.datetime() at?: string;
  }
  const Point = PointModel as typeof PointModel & ColumnsOf<PointModel>;
  @model('dtz_s.date')
  class DateModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.datetime() at?: string;
  }
  @model('position')
  class PositionModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.datetime() at?: string;
  }
  const Position = PositionModel as typeof PositionModel & ColumnsOf<PositionModel>;
  const QualifiedDate = DateModel as typeof DateModel & ColumnsOf<DateModel>;

  return { Base, Event, Slot, Note, Point, Position, QualifiedDate };
}

/** The stored values as UTC wall-clock text, whatever the session's time zone. */
const STORED = `SELECT id, plain::text AS plain, (zoned AT TIME ZONE 'UTC')::text AS zoned FROM dtz_event ORDER BY id`;

let admin: ReturnType<typeof defineModels>;
beforeAll(async () => {
  useSession('UTC');
  admin = defineModels();
  await admin.Base.execute('DROP SCHEMA IF EXISTS dtz_s CASCADE');
  for (const t of ['dtz_event', 'dtz_slot', 'dtz_note', 'public.point', 'position']) await admin.Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await admin.Base.execute('CREATE TABLE dtz_event (id int PRIMARY KEY, plain timestamp, zoned timestamptz)');
  await admin.Base.execute('CREATE TABLE dtz_slot (room int, at timestamptz, label text, PRIMARY KEY (room, at))');
  await admin.Base.execute('CREATE TABLE dtz_note (id int PRIMARY KEY, room int, at timestamptz)');
  await admin.Base.execute('CREATE TABLE public.point (id int PRIMARY KEY, at timestamptz)');
  await admin.Base.execute('CREATE TABLE position (id int PRIMARY KEY, at timestamptz)');
  await admin.Base.execute('CREATE SCHEMA dtz_s');
  await admin.Base.execute('CREATE TABLE dtz_s.date (id int PRIMARY KEY, at timestamptz)');
});
beforeEach(async () => {
  for (const t of ['dtz_event', 'dtz_slot', 'dtz_note', 'public.point', 'position', 'dtz_s.date']) await admin.Base.execute(`TRUNCATE ${t}`);
});
afterAll(async () => {
  await admin.Base.execute('DROP SCHEMA IF EXISTS dtz_s CASCADE');
  for (const t of ['dtz_event', 'dtz_slot', 'dtz_note', 'public.point', 'position']) await admin.Base.execute(`DROP TABLE IF EXISTS ${t}`);
  await closeAllPools();
  if (savedOptions === undefined) delete process.env.PGOPTIONS;
  else process.env.PGOPTIONS = savedOptions;
});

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
    expect(await idsOf([[col, new Date(ISO)]])).toEqual([1]);
    expect(await idsOf([[col, ISO]])).toEqual([1]);
    expect(await idsOf([[col, [new Date(ISO), new Date(LATER)]]])).toEqual([1, 2]);
    expect(await idsOf([[sql`${col} >= ?`, LATER]])).toEqual([2]);
    expect(await idsOf([[col, null]])).toEqual([3]);
    expect(await idsOf([[col, undefined]])).toEqual([]);
    // What was read finds its own row again
    const [read] = await Event.find([[Event.id, 1]] as never);
    expect(await idsOf([[col, read[name]]])).toEqual([1]);
    // As the key of an updateMany
    await Base.transaction(() => Event.updateMany(
      [[[col, new Date(LATER)], [Event.id, 20]]] as never,
      { keyColumns: col } as never,
    ));
    expect(await idsOf([[col, new Date(LATER)]])).toEqual([20]);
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
      expect((await M.find([[M.at, new Date(ISO)]] as never)).map((r) => r.id)).toEqual([1]);
      expect((await M.find([[M.at, new Date(LATER)]] as never)).map((r) => r.id)).toEqual([2]);
    }
  });
});

describe('relations keyed by a datetime', () => {
  it('tell apart the two readings of a repeated local hour', async () => {
    useSession('America/New_York');
    const { Slot, Note } = defineModels();
    // 01:30 happens twice on 2026-11-01: at -04 (05:30Z) and, an hour later, at -05 (06:30Z)
    const both = ['2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z'];
    await admin.Base.execute("INSERT INTO dtz_slot VALUES (1, ?, 'first'), (1, ?, 'second')", both);
    await admin.Base.execute('INSERT INTO dtz_note VALUES (1, 1, ?), (2, 1, ?)', both);
    for (const [label, id] of [['first', 1], ['second', 2]] as const) {
      const [slot] = await Slot.find([[Slot.label, label]] as never);
      const ids = async (notes: Promise<{ id?: number }[]>) => (await notes).map((n) => n.id);
      expect(await ids(slot.notes)).toEqual([id]);
      expect(await ids(slot.fewNotes)).toEqual([id]);
      expect(await ids(slot.sameTime)).toEqual([id]);
      expect(await ids(slot.fewSameTime)).toEqual([id]);
      const [note] = await Note.find([[Note.id, id]] as never);
      expect((await note.slot)?.label).toBe(label);
    }
  });
});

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
        @column.number({ primaryKey: true }) id?: number;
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
