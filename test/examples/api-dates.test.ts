// The `#region <symbol>` blocks are shown on the API page of that symbol (`npm run docs:check`).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, closeAllPools, formatLocalDate, model, column } from 'litedbmodel';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';

// #region model date-columns
// Declare a date-only column with date(), which takes the text of a day, and a point in time with datetime(); both read back as strings
@model('example_events')
class EventModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() created_at?: string;
  @column.date() held_on?: string;
}
const Event = EventModel.asModel();

async function save(createdAt: Date, heldOn: Date) {
  await DBModel.transaction(() => Event.create([[Event.id, 1n], [Event.created_at, createdAt], [Event.held_on, formatLocalDate(heldOn)]]));
  const [event] = await Event.find([[Event.id, 1n]]);
  return event!;
}
// #endregion

const dialects = [
  ['sqlite', sqliteConfig, 'id INTEGER PRIMARY KEY, created_at TEXT, held_on TEXT'],
  ['postgres', pgConfig, 'id BIGINT PRIMARY KEY, created_at TIMESTAMPTZ, held_on DATE'],
  ['mysql', mysqlConfig, 'id BIGINT PRIMARY KEY, created_at DATETIME, held_on DATE'],
] as const;

// @verifies COL-3-02, COL-2-01
describe.each(dialects)('API examples: dates on %s', (_, config, columns) => {
  beforeAll(async () => {
    DBModel.setConfig(config);
    await DBModel.execute('DROP TABLE IF EXISTS example_events');
    await DBModel.execute(`CREATE TABLE example_events (${columns})`);
  });
  afterAll(() => closeAllPools());

  it('writes a day and a point in time, and reads strings back', async () => {
    const createdAt = new Date('2024-06-15T10:30:00.000Z');
    const event = await save(createdAt, new Date(2024, 5, 15));
    expect(event.held_on).toBe('2024-06-15');
    // #region model datetime-parse
    // new Date() takes the string as it is, also the PostgreSQL form '2024-06-15 10:30:00+00' (a space, no T)
    const parsed = new Date(event.created_at!);
    // #endregion
    expect(typeof event.created_at).toBe('string');
    expect(parsed.getTime()).toBe(createdAt.getTime());
  });
});

// @verifies DOCS-1
it('a datetime with a T and a +00 offset is not a date', () => {
  // #region model datetime-parse
  // Do not turn the space into a T: with a T, the offset has to be written +00:00
  const broken = new Date('2024-06-15T10:30:00+00'); // Invalid Date
  // #endregion
  expect(Number.isNaN(broken.getTime())).toBe(true);
});
