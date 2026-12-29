/** What the corpus of `conformance/cases/FR-024-subquery-types.ts` holds, written by hand from the seed in `conformance/harness.ts`: the corpus is captured from the pipeline, and cannot say that the pipeline is right. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { exec } from '../../conformance/cases/FR-024-subquery-types';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
const number = (v: unknown): number => Number((v as { $bigint?: string }).$bigint ?? v);
const ids = (rows: unknown): number[] => (rows as Record<string, unknown>[]).map((r) => number(r.id ?? r.author_id));
const codes = (rows: unknown): number[] => (rows as Record<string, unknown>[]).map((r) => number(r.code));

// Lot 1 has the note 'paid' of 2026-06-01, true; lot 2 the note '7' of 2026-06-02, false; lot 3 none. '007' is no '7'.
const READ: Record<string, number[]> = {
  'lotsOfCodes: inSubquery(), texts where the model outside has a number': [1],
  'lotsNotOfDays: notInSubquery(), days where the model outside has a number': [2, 3],
  'lotsOfTimes: exists(), times where the model outside has a number': [2],
  'lotsNotOfFlags: notExists(), booleans where the model outside has a number': [2, 3],
  'lotsOfAny: a list of texts that may be left out': [1],
  'lotsOfAny: a list of days and one of times that may be left out': [2],
  'lotsJoinedByCodes: a column of a joined table, written with its table': [1],
  // Lot 3 has a note that is written at the first of the times.
  'lotsJoinedByTimes: times given as Date for a column of a joined table': [3],
  'lotsJoinedNotByTimes: NOT IN (?) of times given as Date for a column of a joined table': [1, 2],
  'lotsJoinedButOf: NOT IN (?) of a list of texts that may be left out': [2],
  'lotsJoinedButOf: NOT IN (?) of a list of times that may be left out': [1, 2],
  'lotsJoinedButOf: every list of NOT IN (?) is left out': [1, 2],
  'lotsJoinedButOf: NOT IN (?) of an empty list': [],
  'lotNotesEither: a list of texts in an or()': [1],
  'lotNotesEither: a list of times in an or()': [2],
  'lotNotesEither: no value in the lists of an or()': [2],
  'lotNotesEitherNot: NOT IN (?) of a list of texts in an or()': [2],
  'lotNotesEitherNot: NOT IN (?) of an empty list in an or()': [1],
  'lotsKeyedByCode: a composite key of a column of the model that is read and one of a joined table': [1],
  'lotsKeyedByDay: a composite key of columns of a joined table': [2],
  // The posts of the query are 10 'a1' and 11 'a2'; the authors of the report 1 'Ada' and 2 'Bob'.
  'firstTwoKeyed: a composite key of a model of a query': [11],
  'reportKeyed: a composite key of a model of a query with arguments': [2],
};
const LEFT: Record<string, number[]> = {
  'removeLotNotesEither: DELETE of the rows of a list of texts in an or()': [2],
  'removeLotsNotOfDays: DELETE of the rows of notInSubquery() with a list of days': [1, 2],
  'removeLotsOfTimes: DELETE of the rows of exists() with a list of times': [2, 3],
};

// @verifies COND-5-01, SQL-2
it.each(exec.map((c) => c.id))('%s', (id) => {
  const of = vectors.filter((v) => v.case === id);
  expect(of.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  for (const v of of) {
    const after = v.expectedDbState?.[0]?.rows;
    if (id in READ) expect(ids(v.expectedResult), v.dialect).toEqual(READ[id]);
    else if (id in LEFT) expect(ids(after), v.dialect).toEqual(LEFT[id]);
    else expect(codes(after), v.dialect).toEqual([9, 2, 3]);
  }
});
