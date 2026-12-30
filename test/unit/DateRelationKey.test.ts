/**
 * A relation key that a model reads as a `Date` is told apart to the millisecond: each parent gets the rows of its
 * own key.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll } from 'vitest';
import { DBModel, model, column, hasMany, hasOne, belongsTo } from '../../src';
import type { ColumnsOf } from '../../src';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);

@model('drk_entry')
class EntryModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() at?: Date;
  override typeCastFromDB(): void {
    super.typeCastFromDB();
    this.at = new Date(this.at as unknown as string);
  }
  @column.text() org?: string;
  @belongsTo(() => [Entry.at, Slot.at])
  declare slot: Promise<SlotModel | null>;
}
const Entry = EntryModel as typeof EntryModel & ColumnsOf<EntryModel>;

@model('drk_slot')
class SlotModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.passthrough() at?: Date;
  override typeCastFromDB(): void {
    super.typeCastFromDB();
    this.at = new Date(this.at as unknown as string);
  }
  @column.text() org?: string;
  @hasMany(() => [Slot.at, Entry.at])
  declare entries: Promise<EntryModel[]>;
  @hasMany(() => [[Slot.at, Entry.at], [Slot.org, Entry.org]])
  declare entriesComposite: Promise<EntryModel[]>;
  @hasOne(() => [Slot.at, Entry.at])
  declare entry: Promise<EntryModel | null>;
}
const Slot = SlotModel as typeof SlotModel & ColumnsOf<SlotModel>;

beforeAll(async () => {
  for (const table of ['drk_slot', 'drk_entry']) {
    await Base.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, at TEXT, org TEXT)`);
    await Base.execute(`INSERT INTO ${table} VALUES (1, '2026-01-01T00:00:00.001Z', 'acme'), (2, '2026-01-01T00:00:00.002Z', 'acme')`);
  }
});

// @verifies REL-1
describe('date-time relation keys that differ only in milliseconds', () => {
  // @verifies REL-1
  it('hasMany, hasOne and belongsTo give each parent its own rows', async () => {
    const slots = await Slot.find([], { order: 'id' });
    expect(await Promise.all(slots.map(async (s) => (await s.entries).map((e) => e.id)))).toEqual([[1n], [2n]]);
    expect(await Promise.all(slots.map(async (s) => (await s.entriesComposite).map((e) => e.id)))).toEqual([[1n], [2n]]);
    expect(await Promise.all(slots.map(async (s) => (await s.entry)?.id))).toEqual([1n, 2n]);
    const entries = await Entry.find([], { order: 'id' });
    expect(await Promise.all(entries.map(async (e) => (await e.slot)?.id))).toEqual([1n, 2n]);
  });
});
