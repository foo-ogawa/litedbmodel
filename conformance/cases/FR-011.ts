import type { ExecCase } from '../harness';

const write = { entry: 'roundTripColumns', writes: true, verifies: ['FR-011-02', 'COL-8-01', 'GEN-12-01'] } as const;

const none = { texts: null, ints: null, numbers: null, flags: null, times: null };
const empty = { texts: [], ints: [], numbers: [], flags: [], times: [] };
const mixed = {
  texts: ['', 'a"b\\c,{d}', '水'], ints: [-2147483648, 2147483647], numbers: [-0.25, null, 0.125],
  flags: [true, null, false], times: ['2024-02-29 23:59:59.999', null, '2024-03-01 00:00:00.001'],
};
const single = { texts: ['one'], ints: [0], numbers: [0.5], flags: [false], times: ['2000-02-29 00:00:00.125'] };
const ids = ['SELECT id FROM conf_column_samples ORDER BY id'];
const arrays = [{ id: 1, ...empty }, { id: 2, ...mixed }, { id: 3, ...none }, { id: 4, ...single }];

/** A float of 16 digits. */
const level = 90.28571428571429;
const worded = { writes: true, dbState: ['SELECT * FROM trait ORDER BY class'], verifies: ['FR-011-02'] } as const;
const routed = { writes: true, dbState: [`SELECT id, ${['class', 'from'].map((k) => `CASE WHEN CAST(doc AS CHAR(80)) LIKE '%"${k}"%' THEN 1 ELSE 0 END AS has_${k}`).join(', ')} FROM conf_routes ORDER BY id`], verifies: ['FR-011-02'] } as const;
const named = { writes: true, dbState: ['SELECT * FROM func ORDER BY id', 'SELECT * FROM impl ORDER BY id'], verifies: ['FR-011-02'] } as const;
const lamps = { writes: true, dbState: ['SELECT id, level FROM conf_lamps ORDER BY id', 'SELECT id FROM conf_lamps WHERE lit = TRUE ORDER BY id'], verifies: ['FR-011-02'] } as const;

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  {
    ...write,
    id: 'roundTripColumns: lower limits and empty arrays',
    input: { row: {
      id: 1n, n: -9223372036854775808n, body: '', ratio: -Number.MAX_VALUE,
      amount: '-999999999999999999999999999999999999.99', flag: false,
      at: '1000-01-01 00:00:00.001', day: '1000-01-01', uid: '00000000-0000-0000-0000-000000000000',
      data: null, texts: [], ints: [], numbers: [], flags: [], times: [], raw: '17',
    } },
    dbState: ["SELECT id FROM conf_column_samples WHERE at = '1000-01-01 00:00:00.001' ORDER BY id"],
  },
  {
    ...write,
    id: 'roundTripColumns: upper limits and mixed arrays',
    input: { row: {
      id: 2n, n: 9223372036854775807n, body: "a'b\\c\n🌱", ratio: Number.MAX_VALUE,
      amount: '999999999999999999999999999999999999.99', flag: true,
      at: '9999-12-31 23:59:59.999', day: '9999-12-31', uid: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      data: null,
      texts: ['', '水'], ints: [-2147483648n, 2147483647n],
      numbers: [-0.25, null, 0.125], flags: [false, null, true],
      times: ['2024-02-29 23:59:59.999', null, '2024-03-01 00:00:00.001'], raw: 'plain',
    } },
    dbState: ["SELECT id FROM conf_column_samples WHERE at = '9999-12-31 23:59:59.999' ORDER BY id"],
  },
  {
    ...write,
    id: 'roundTripColumns: zero and singleton arrays',
    input: { row: {
      id: 3, n: 0, body: 'single', ratio: 0, amount: '0.00', flag: true,
      at: '2000-02-29 00:00:00.125', day: '2000-02-29', uid: '01234567-89ab-4cde-8fab-0123456789ac',
      data: null, texts: ['one'], ints: [0], numbers: [0],
      flags: [false], times: ['2000-02-29 00:00:00.125'], raw: '',
    } },
    dbState: ["SELECT id FROM conf_column_samples WHERE at = '2000-02-29 00:00:00.125' ORDER BY id"],
  },
  {
    ...write,
    id: 'roundTripColumns: null in every nullable column',
    input: { row: {
      id: 4, n: null, body: null, ratio: null, amount: null, flag: null,
      at: null, day: null, uid: null, data: null,
      texts: null, ints: null, numbers: null, flags: null, times: null, raw: null,
    } },
    dbState: ['SELECT id FROM conf_column_samples WHERE at IS NULL ORDER BY id'],
  },
  { ...lamps, id: 'createLamp: a float of 16 digits', entry: 'createLamp', input: { id: 21, lit: true, level } },
  { ...lamps, id: 'createLamps: floats of 16 digits by one statement', entry: 'createLamps', input: { rows: [{ id: 21, lit: true, level }, { id: 22, lit: false, level: -level }, { id: 23, lit: true, level: 0.1 }] } },
  { ...lamps, id: 'relevelLamps: floats of 16 digits by one statement', entry: 'relevelLamps', input: { rows: [{ id: 11, level }, { id: 14, level: -level }] } },
  { ...lamps, id: 'switchLampsOfLevels: rows named by a float of 16 digits', entry: 'switchLampsOfLevels', input: { rows: [{ level, lit: true }, { level: 2.75, lit: false }] } },
  { ...lamps, id: 'switchLampsAt: a float of 16 digits in the condition of a write', entry: 'switchLampsAt', input: { level, lit: true } },
  { ...lamps, id: 'removeLampsAt: a list of floats of 16 digits in the condition of a write', entry: 'removeLampsAt', input: { levels: [level, 0.5] } },
  { id: 'lampsAt: a float of 16 digits', entry: 'lampsAt', input: { level }, verifies: ['FR-011-02'] },
  { id: 'lampsAtLevels: a list of floats of 16 digits', entry: 'lampsAtLevels', input: { levels: [level, 0.5] }, verifies: ['FR-011-02'] },
  { id: 'lampsOfKeys: keys of a boolean and a float of 16 digits', entry: 'lampsOfKeys', input: { keys: [{ lit: false, level }, { lit: true, level: 0.5 }] }, verifies: ['FR-011-02'] },
  // Of names that a language, or the code it calls, has for something else.
  { ...named, id: 'move: one row', entry: 'move', input: { id: 3, type: 't3', fn: 12, self: 's3', def: null, err: 'r3', ctx: 'x3' } },
  { ...named, id: 'print: rows by one statement', entry: 'print', input: { rows: [{ id: 14, fn: 2, nil: 't2', super: 's4', this: 'h4', params: 'p4' }, { id: 15, fn: 1, nil: 't1', super: 's5', this: 'h5', params: 'p5' }] } },
  { ...named, id: 'import: one row named by its key', entry: 'import', input: { sql: 12, params: 'p9', input: 'h9' } },
  { ...worded, id: 'except: rows by one statement', entry: 'except', input: { rows: ['w3', 'w4'].map((w) => ({ class: w, class_: 'a', class__: 'b', input: 'i', handlers: 'h', global: 'g' })) } },
  { ...routed, id: 'exec: documents whose keys are such words', entry: 'exec', input: { rows: [{ id: 1, doc: { class: 'c', from: null } }, { id: 2, doc: { class: 'c', from: 'f' } }] } },
  { ...worded, id: 'raise: rows named by their key', entry: 'raise', input: { rows: [{ class: 'w1', global: 'g8' }, { class: 'w2', global: 'g9' }] } },
  { id: 'del: two of the columns', entry: 'del', input: { words: ['w1', 'w2'] }, verifies: ['FR-011-02'] },
  { id: 'lambda: one argument given', entry: 'lambda', input: { type: 't1' }, verifies: ['FR-011-02'] },
  { id: 'lambda: both arguments given', entry: 'lambda', input: { type: 't1', self: 's2' }, verifies: ['FR-011-02'] },
  { id: 'createArrays: rows of arrays by one statement', entry: 'createArrays', input: { rows: arrays }, writes: true, dbState: ids, verifies: ['FR-011-02'] },
  {
    id: 'changeArrays: arrays of many rows by one statement',
    entry: 'changeArrays',
    input: { rows: arrays, changes: [{ id: 1, ...mixed }, { id: 2, ...none }, { id: 3, ...single }, { id: 9, ...mixed }] },
    writes: true,
    dbState: ids,
    verifies: ['FR-011-02'],
  },
];
