import type { ExecCase } from '../harness';

const target = { n: 9007199254740993n, at: '2024-02-29 23:59:59.125' };

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  {
    id: 'roundTripColumns: preserve significant digits past binary precision',
    entry: 'roundTripColumns',
    input: { row: {
      id: 5, n: null, body: null, ratio: null, amount: '-1234567890123456789012345678.91', flag: null,
      at: null, day: null, uid: null, data: null,
      texts: null, ints: null, numbers: null, flags: null, times: null, raw: null,
    } },
    writes: true,
    dbState: ['SELECT id, amount FROM conf_column_samples ORDER BY id'],
    verifies: ['FR-027-02'],
  },
  {
    id: 'roundTripKeys: distinguish adjacent large integers and nearby instants in a batch',
    entry: 'roundTripKeys',
    input: {
      rows: [target, { ...target, n: target.n - 1n }, { ...target, at: '2024-02-29 23:59:59.126' }],
      ...target,
    },
    writes: true,
    dbState: [
      "SELECT n FROM conf_key_samples WHERE at = '2024-02-29 23:59:59.125' ORDER BY n",
      "SELECT n FROM conf_key_samples WHERE at = '2024-02-29 23:59:59.126' ORDER BY n",
    ],
    verifies: ['FR-027-01', 'FR-027-03'],
  },
];
