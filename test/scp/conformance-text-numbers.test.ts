/** What the corpus of `conformance/cases/FR-024-text-numbers.ts` holds, written by hand from the seed in `conformance/harness.ts`: the corpus is captured from the pipeline, and cannot say that the pipeline is right. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { exec } from '../../conformance/cases/FR-024-text-numbers';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };

const KINDS: Record<string, string[]> = {
  'labelsOfNumber: an integer, where another text begins with it': ['seven'],
  'labelsOfNumber: 0, where other texts are no number': ['no'],
  'labelsOfNumbers: a list of integers': ['seven', 'no'],
  'labelsKeyed: an integer in the keys of a list, where another text begins with it': ['seven'],
  'labelsCast: an integer that is cast to a text': ['seven'],
  'labelsOfFraction: a number with a fraction': ['half'],
  'labelsOfFraction: a whole number': ['yes'],
  'labelsOfFlag: true': ['yes'],
  'labelsOfFlag: false, where other texts are no number': ['no'],
};

// @verifies FR-024-05, FR-024-06
it.each(exec.map((c) => c.id))('%s', (id) => {
  const of = vectors.filter((v) => v.case === id);
  expect(of.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  for (const v of of) expect((v.expectedResult as unknown as { kind: string }[]).map((row) => row.kind), v.dialect).toEqual(KINDS[id]);
});
