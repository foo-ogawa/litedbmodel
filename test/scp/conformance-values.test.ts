// @verifies FR-027-01, FR-027-02, FR-027-03
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };

// Both tables start empty. Never convert the large keys or the decimal to Number.
const amount = '-1234567890123456789012345678.91';
const high = { $bigint: '9007199254740993' };
const low = { $bigint: '9007199254740992' };
const HELD: Record<string, (v: ExecVector) => void> = {
  'roundTripColumns: preserve significant digits past binary precision': (v) => {
    expect(v.expectedResult).toEqual([expect.objectContaining({ amount })]);
    expect(v.expectedDbState![0].rows).toEqual([expect.objectContaining({ amount })]);
  },
  'roundTripKeys: distinguish adjacent large integers and nearby instants in a batch': (v) => {
    // The first instant has both keys in ascending order. Only the larger key recurs one ms later.
    const [first, second] = v.expectedDbState!;
    expect(first.rows).toEqual([{ n: low }, { n: high }]);
    expect(second.rows).toEqual([{ n: high }]);

    // Both lookups must return just the intersection of the two key components.
    const selected = [{ n: high, at: expect.stringMatching(/^2024-02-29[ T]23:59:59\.1250*(?:Z|[+]00(?::?00)?)?$/) }];
    expect(v.expectedResult).toEqual({ keyed: selected, matched: selected });
  },
};

it.each(Object.keys(HELD))('%s', (name) => {
  const found = vectors.filter((v) => v.case === name);
  expect(found.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  for (const v of found) HELD[name](v);
});
