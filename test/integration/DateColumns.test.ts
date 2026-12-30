/**
 * A `Date` in a column of times is the instant, on the three databases, whichever way it is written or compared. A column of
 * days takes the text of a day: which day a `Date` is in depends on the time zone, which `formatLocalDate` and `formatUTCDate` name.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, formatLocalDate, formatUTCDate, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { DatesRepo, Day } from './authored/dates-repo';

const AT = new Date('2024-01-01T20:00:00.000Z');
const NEXT = new Date('2024-01-03T02:00:00.000Z');
/** The dates of the two in each zone: `AT` is the next day in Tokyo, `NEXT` the day before in New York. */
const ZONES = { 'Asia/Tokyo': ['2024-01-02', '2024-01-03'], 'America/New_York': ['2024-01-01', '2024-01-02'] } as const;

// @verifies GEN-4-1, COL-3-02, COL-7-01, COND-14
describe.each(Object.keys(ZONES) as (keyof typeof ZONES)[])('a day and a Date in %s', (zone) => {
  const before = process.env.TZ;
  beforeAll(() => { process.env.TZ = zone; });
  afterAll(() => { process.env.TZ = before; });

  describe.each(DIALECTS)('%s', (dialect) => {
    const time = { postgres: 'TIMESTAMP(3)', mysql: 'DATETIME(3)', sqlite: 'TEXT' }[dialect];
    const [day, next] = ZONES[zone];
    const { methods, own, seed } = boundAndDirect({
      source: 'test/integration/authored/dates-repo.ts',
      behavior: 'DatesRepo',
      target: DatesRepo,
      tables: ['wd_items'],
      schema: () => ['DROP TABLE IF EXISTS wd_items', `CREATE TABLE wd_items (id BIGINT PRIMARY KEY, d DATE, at ${time})`, `INSERT INTO wd_items (id, d) VALUES (1, '2000-01-01')`],
      calls: {
        create: [[2n, day, AT]],
        upsert: [[1n, day, AT], [2n, day, AT]],
        createMany: [[[{ id: 2n, d: day, at: AT }, { id: 3n, d: next, at: NEXT }]]],
        update: [[1n, day, AT]],
        updateMany: [[[{ id: 1n, d: day, at: AT }]]],
        on: [[day]],
        at: [[AT]],
        since: [[day, AT]],
        sinceByModel: [[day, AT]],
        asText: [[day, AT]],
        between: [[day, next]],
        among: [[[day, next]], [[]]],
        constant: [[]],
      },
    }, dialect);

    it('is written and found as the day and the time it is', async () => {
      expect([formatLocalDate(AT), formatLocalDate(NEXT)]).toEqual([day, next]);
      expect([formatUTCDate(AT), formatUTCDate(NEXT)]).toEqual(['2024-01-01', '2024-01-03']);
      for (const m of [own, methods]) {
        await Middleware.run(async () => {
          await seed();
          await DBModel.transaction(async () => {
            await m.create(2n, day, AT);
            await m.upsert(3n, next, NEXT);
            await m.createMany([{ id: 4n, d: day, at: AT }, { id: 5n, d: next, at: NEXT }]);
            await m.updateMany([{ id: 1n, d: day, at: AT }]);
          });
          const days = async (name: string, ...args: unknown[]): Promise<unknown> => ((await m[name](...args)) as { id: bigint; d: string }[]).map((r) => [r.id, r.d]);
          const [first, second] = [[[1n, day], [2n, day], [4n, day]], [[3n, next], [5n, next]]];
          expect(await days('on', day)).toEqual(first);
          expect(await days('on', next)).toEqual(second);
          expect(await days('at', NEXT)).toEqual(second);
          for (const since of ['since', 'sinceByModel', 'asText']) expect(await days(since, next, NEXT), since).toEqual(second);
          expect(await days('between', day, day)).toEqual(first);
          expect(await days('among', [next])).toEqual(second);
          expect(await days('constant')).toEqual(first);
          await DBModel.transaction(() => m.update(1n, next, NEXT));
          expect(await days('on', next)).toEqual([[1n, next], ...second]);
        });
      }
    });

    it('is no Date for a column of days', () => Middleware.run(async () => {
      await seed();
      const refused = /a Date is no value of a column declared @column\.date\(\), which takes a text \(in 'd'\)/;
      await expect(DBModel.transaction(() => Day.create([[Day.id, 9n], [Day.d, AT]]))).rejects.toThrow(refused);
      await expect(Day.find([[Day.d, AT as never]])).rejects.toThrow(refused);
      expect((await Day.find([])).map((r) => r.id)).toEqual([1n]);
    }));
  });
});
