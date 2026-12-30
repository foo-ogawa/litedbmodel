/**
 * A `Date` in a column of dates is the date of the time zone the program runs in, on the three databases, whichever way it is
 * written or compared; in a column of times it is the instant.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { DatesRepo } from './authored/dates-repo';

const AT = new Date('2024-01-01T20:00:00.000Z');
const NEXT = new Date('2024-01-03T02:00:00.000Z');
/** The dates of the two in each zone: `AT` is the next day in Tokyo, `NEXT` the day before in New York. */
const ZONES = { 'Asia/Tokyo': ['2024-01-02', '2024-01-03'], 'America/New_York': ['2024-01-01', '2024-01-02'] } as const;

// @verifies GEN-4-1, COL-3-02, COND-14
describe.each(Object.keys(ZONES) as (keyof typeof ZONES)[])('a Date in %s', (zone) => {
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
        create: [[2n, AT]],
        upsert: [[1n, AT], [2n, AT]],
        createMany: [[[{ id: 2n, d: AT }, { id: 3n, d: NEXT }]]],
        update: [[1n, AT]],
        updateMany: [[[{ id: 1n, d: AT }]]],
        on: [[AT]],
        at: [[AT]],
        since: [[AT]],
      sinceByModel: [[AT]],
        asText: [[AT]],
        ofTwo: [[AT]],
        between: [[AT, NEXT]],
        among: [[[AT, NEXT]], [[]]],
        constant: [[]],
      },
    }, dialect);

    it('is written and found as the same date', async () => {
      expect(new Date('2024-06-01T00:00:00Z').getDate()).toBe(zone === 'Asia/Tokyo' ? 1 : 31);
      for (const m of [own, methods]) {
        await Middleware.run(async () => {
          await seed();
          await DBModel.transaction(async () => {
            await m.create(2n, AT);
            await m.upsert(3n, NEXT);
            await m.createMany([{ id: 4n, d: AT }, { id: 5n, d: NEXT }]);
            await m.updateMany([{ id: 1n, d: AT }]);
          });
          const days = async (name: string, ...args: unknown[]): Promise<unknown> => ((await m[name](...args)) as { id: bigint; d: string }[]).map((r) => [r.id, r.d]);
          const [first, second] = [[[1n, day], [2n, day], [4n, day]], [[3n, next], [5n, next]]];
          expect(await days('on', AT)).toEqual(first);
          expect(await days('on', NEXT)).toEqual(second);
          expect(await days('at', NEXT)).toEqual(second);
          expect(await days('since', NEXT)).toEqual(second);
          expect(await days('asText', NEXT)).toEqual(second);
          expect(await days('ofTwo', NEXT)).toEqual(second);
          expect(await days('between', AT, AT)).toEqual(first);
          expect(await days('among', [NEXT])).toEqual(second);
          expect(await days('constant')).toEqual(first);
          await DBModel.transaction(() => m.update(1n, NEXT));
          expect(await days('on', NEXT)).toEqual([[1n, next], ...second]);
        });
      }
    });
  });
});
