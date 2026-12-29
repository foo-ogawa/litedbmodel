// @verifies FR-019-01, FR-019-03
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { LivedbVector } from '../../conformance/gen-livedb';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors-livedb/livedb.json'), 'utf8')) as { vectors: LivedbVector[] };

it.each(['sqlite', 'postgres', 'mysql'])('%s reads required and optional text columns', (dialect) => {
  const result = (entry: string, id: number) => {
    const matches = vectors.filter((v) => v.dialect === dialect && v.entry === entry && (v.input as { id: number }).id === id);
    expect(matches, entry).toHaveLength(1);
    return matches[0]!.expectedResult;
  };
  // The two rows differ in whether the required name is present.
  expect(result('namesOf', 1)).toEqual([{ id: { $bigint: '1' }, name: 'Ada' }]);
  expect(result('namesOf', 2)).toEqual({ $fails: true });
  // The update changes the title only. The optional status must remain present as null.
  expect(result('renameUnpublished', 13)).toMatchObject([
    { id: { $bigint: '10' }, status: 'live' },
    { id: { $bigint: '13' }, status: null },
  ]);
});
