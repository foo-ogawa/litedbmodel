// @verifies FR-011-01, FR-011-02
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
const big = (digits: string) => ({ $bigint: digits });

// Each isolated write starts with an empty table. Allow only equivalent timestamp spellings.
const expected = {
  'roundTripColumns: lower limits and empty arrays': {
    id: big('1'), n: big('-9223372036854775808'), body: '', ratio: -1.7976931348623157e308,
    amount: '-999999999999999999999999999999999999.99', flag: false,
    at: expect.stringMatching(/^1000-01-01[ T]00:00:00\.0010*Z?$/), day: '1000-01-01',
    uid: '00000000-0000-0000-0000-000000000000',
    data: null, texts: [], ints: [], numbers: [], flags: [], times: [], raw: '17',
  },
  'roundTripColumns: upper limits and mixed arrays': {
    id: big('2'), n: big('9223372036854775807'), body: "a'b\\c\n🌱", ratio: 1.7976931348623157e308,
    amount: '999999999999999999999999999999999999.99', flag: true,
    at: expect.stringMatching(/^9999-12-31[ T]23:59:59\.9990*Z?$/), day: '9999-12-31',
    uid: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
    data: null,
    texts: ['', '水'], ints: [big('-2147483648'), big('2147483647')],
    numbers: [-0.25, null, 0.125], flags: [false, null, true],
    times: [expect.stringMatching(/^2024-02-29[ T]23:59:59\.9990*Z?$/), null,
      expect.stringMatching(/^2024-03-01[ T]00:00:00\.0010*Z?$/)], raw: 'plain',
  },
  'roundTripColumns: zero and singleton arrays': {
    id: big('3'), n: big('0'), body: 'single', ratio: 0, amount: '0.00', flag: true,
    at: expect.stringMatching(/^2000-02-29[ T]00:00:00\.1250*Z?$/), day: '2000-02-29',
    uid: '01234567-89ab-4cde-8fab-0123456789ac',
    data: null, texts: ['one'], ints: [big('0')], numbers: [0],
    flags: [false], times: [expect.stringMatching(/^2000-02-29[ T]00:00:00\.1250*Z?$/)], raw: '',
  },
  'roundTripColumns: null in every nullable column': {
    id: big('4'), n: null, body: null, ratio: null, amount: null, flag: null,
    at: null, day: null, uid: null, data: null,
    texts: null, ints: null, numbers: null, flags: null, times: null, raw: null,
  },
};

it.each(Object.entries(expected))('%s', (name, row) => {
  const found = vectors.filter((v) => v.case === name);
  expect(found.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  for (const v of found) {
    expect(v.expectedResult).toStrictEqual([row]);
    expect(v.expectedDbState![0].rows).toStrictEqual([{ id: row.id }]);
  }
});

it.each(['sqlite', 'postgres', 'mysql'])('arrays of many rows are written by one statement and read back [%s]', (dialect) => {
  const get = (name: string) => vectors.find((v) => v.dialect === dialect && v.case === name)!;
  const at = (time: string) => expect.stringMatching(new RegExp(`^${time.replace(' ', '[ T]').replace('.', '\\.')}0*Z?$`));
  const none = { texts: null, ints: null, numbers: null, flags: null, times: null };
  const empty = { texts: [], ints: [], numbers: [], flags: [], times: [] };
  const mixed = {
    texts: ['', 'a"b\\c,{d}', '水'], ints: [big('-2147483648'), big('2147483647')], numbers: [-0.25, null, 0.125],
    flags: [true, null, false], times: [at('2024-02-29 23:59:59.999'), null, at('2024-03-01 00:00:00.001')],
  };
  const single = { texts: ['one'], ints: [big('0')], numbers: [0.5], flags: [false], times: [at('2000-02-29 00:00:00.125')] };
  const created = get('createArrays: rows of arrays by one statement');
  expect(created.expectedResult).toStrictEqual([{ id: big('1'), ...empty }, { id: big('2'), ...mixed }, { id: big('3'), ...none }, { id: big('4'), ...single }]);
  expect(created.expectedStatements).toHaveLength(2);
  // The change of 9 names no row, and 4 is not changed.
  const changed = get('changeArrays: arrays of many rows by one statement');
  expect(changed.expectedResult).toStrictEqual([{ id: big('1'), ...mixed }, { id: big('2'), ...none }, { id: big('3'), ...single }, { id: big('4'), ...single }]);
  expect(changed.expectedStatements).toHaveLength(3);
});
