/** What the corpus of `conformance/cases/FR-026.ts` holds, written by hand from the seed in `conformance/harness.ts`: the corpus is captured from the pipeline, and cannot say by itself whether a result is right. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
type Row = Record<string, unknown>;
const id = (v: unknown): number => Number((v as { $bigint?: string }).$bigint ?? v);
const ids = (rows: unknown): number[] => (rows as Row[]).map((r) => id(r.id));
const bodies = (v: ExecVector): unknown => (v.expectedDbState![0].rows as Row[]).map((r) => [id(r.id), r.body]);
/** The ids of the notes a reader has: of the same id, of its own, and all of its own. */
const notes = (r: Row): unknown[] => [r.sameNote, r.ownNote].map((n) => (n === null ? null : id((n as Row).id))).concat([ids(r.ownNotes)] as never);
const SEED = [[1, 'n1'], [2, 'n2 archived'], [3, 'n3'], [4, 'n4 archived']];

const HELD: Record<string, (v: ExecVector) => void> = {
  'notesByAuthor: every row of the author is left out by the default filter': (v) => expect(v.expectedResult).toEqual([]),
  'countNotesOf: the default filter applies to a count': (v) => expect(id(v.expectedResult)).toBe(1),
  'countNotesOf: every row is left out': (v) => expect(id(v.expectedResult)).toBe(0),
  'newestNoteOf: the newest row is left out by the default filter': (v) => expect(id((v.expectedResult as unknown as Row).id)).toBe(1),
  'newestNoteOf: every row is left out': (v) => expect(v.expectedResult).toBeNull(),
  'notesOfIds: keys of rows the default filter leaves out': (v) => expect(ids(v.expectedResult)).toEqual([1, 3]),
  'usersWithFilteredRelations: the default filter of the model a relation reads': (v) =>
    expect((v.expectedResult as unknown as Row[]).map((u) => [ids(u.notes), ids(u.latestNote)])).toEqual([[[1], [1]], [[3], [3]], [[], []]]),
  // Notes 2 and 4 are archived: user 2 has no note of the same id, and user 3 wrote note 4 alone.
  'readersWithNotes: the relations of one row that read a model with a default filter': (v) => expect((v.expectedResult as unknown as Row[]).map(notes)).toEqual([[1, 1, [1]], [null, 3, [3]], [3, null, []]]),
  'readerWithNotes: of a parent read by itself, a relation whose row is left out': (v) => expect(notes(v.expectedResult as unknown as Row)).toEqual([null, 3, [3]]),
  'readerWithNotes: of a parent read by itself, every row of its author is left out': (v) => expect(notes(v.expectedResult as unknown as Row)).toEqual([3, null, []]),
  'renameNote: the only row given is left out by the default filter': (v) => expect(bodies(v)).toEqual(SEED),
  'renameNotes: of the rows given, one is left out': (v) => expect(bodies(v)).toEqual([SEED[0], SEED[1], [3, 'three'], SEED[3]]),
  'removeNote: the only row given is left out by the default filter': (v) => expect(bodies(v)).toEqual(SEED),
  'removeNotes: of the rows given, two are left out': (v) => expect(bodies(v)).toEqual([SEED[0], SEED[1], SEED[3]]),
  'entriesInOrder: the order of the call replaces that of the model': (v) => expect(ids(v.expectedResult)).toEqual([1, 2]),
  // Without an order of the call.
  'entries: the order and the select of the model': (v) => expect(ids(v.expectedResult)).toEqual([2, 1]),
};

// @verifies MODEL-2, MODEL-3, FR-026-01, FR-026-02, FR-026-03
it.each(Object.keys(HELD))('%s', (name) => {
  const found = vectors.filter((v) => v.case === name);
  expect(found.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  for (const v of found) HELD[name](v);
});
