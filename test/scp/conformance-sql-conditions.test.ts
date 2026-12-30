/** What the corpus of `conformance/cases/FR-021.ts` holds, written by hand from the seed in `conformance/harness.ts` (posts 10, 11, 12): the corpus is captured from the pipeline, and cannot say by itself whether a result is right. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
type Row = Record<string, unknown>;
const id = (v: unknown): number => Number((v as { $bigint?: string }).$bigint ?? v);
const titles = (v: ExecVector): unknown => (v.expectedDbState![0].rows as Row[]).map((r) => [id(r.id), r.title]);

const HELD: Record<string, (v: ExecVector) => void> = {
  'postsByMixedBounds: read inside both bounds': (v) => expect((v.expectedResult as unknown as Row[]).map((r) => id(r.id))).toEqual([11]),
  'countByMixedBounds: count inside both bounds': (v) => expect(id(v.expectedResult)).toBe(1),
  'updateByMixedBounds: retain both outside titles': (v) => expect(titles(v)).toEqual([[10, 'a1'], [11, 'revised'], [12, 'b1']]),
  'deleteByMixedBounds: retain both outside posts': (v) => expect(titles(v)).toEqual([[10, 'a1'], [12, 'b1']]),
};

// @verifies FR-021-02
it.each(Object.keys(HELD))('%s', (name) => {
  const found = vectors.filter((v) => v.case === name);
  expect(found.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  for (const v of found) HELD[name](v);
});
