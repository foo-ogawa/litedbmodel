/** The read of a model that declares relations is that of one that declares none: one statement and the same rows, which every language runs. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector, Suite } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(resolve(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as Suite;

// @verifies FR-003-03
it.each(['sqlite', 'postgres', 'mysql'])('declared relations change nothing of the read of the parents on %s', (dialect) => {
  const [declared, plain, read] = ['boxesAlone', 'plainBoxes', 'boxesWithAll'].map((entry) => (vectors as readonly ExecVector[]).find((v) => v.entry === entry && v.dialect === dialect && (entry !== 'boxesWithAll' || v.case.includes('some parents')))!);
  expect(declared.expectedStatements).toHaveLength(1);
  expect(declared.expectedStatements).toEqual(plain.expectedStatements);
  expect(declared.expectedResult).toEqual(plain.expectedResult);
  // With the relations read, the parents are still read by that statement. They are more, and MySQL takes a parameter for each.
  const [of, all] = [plain, read].map((v) => v.expectedStatements[0].sql.replace(/\?(?:, \?)*/, '?'));
  expect(all).toBe(of);
});
