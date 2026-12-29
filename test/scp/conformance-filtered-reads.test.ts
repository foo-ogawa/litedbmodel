/**
 * The frozen conformance corpus answers ONLY the rows a read's conditions admit: a model's default filter
 * (`@model({ filter })`) on a declared read, and a relation's declared `where` and its target's default
 * filter on the relation batch — unlimited and per-parent `limit` alike.
 *
 * The corpus is captured FROM the pipeline, so it cannot by itself say whether a row should be there.
 * This test states the admitted ids independently (from the seed in `conformance/harness.ts`), so a
 * pipeline that drops a condition is caught on every dialect — and, since each language leg is
 * byte-compared against this same corpus, on every language.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Vector {
  readonly dialect: string;
  readonly entry: string;
  readonly input: Record<string, unknown>;
  readonly expectedResult: unknown;
}

const corpus = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as {
  vectors: Vector[];
};

const idOf = (row: unknown): number => Number((row as { id: { $bigint: string } }).id.$bigint);
const vectorsOf = (entry: string): Vector[] => corpus.vectors.filter((v) => v.entry === entry);

// @verifies MODEL-3
describe('conformance corpus: filtered reads', () => {
  it('holds every filtered entry on all three dialects', () => {
    for (const entry of ['notes', 'notesByAuthor', 'usersWithFilteredRelations']) {
      expect(new Set(vectorsOf(entry).map((v) => v.dialect))).toEqual(new Set(['mysql', 'postgres', 'sqlite']));
    }
  });

  it("a declared read applies the model's default filter", () => {
    for (const v of vectorsOf('notes')) expect((v.expectedResult as unknown[]).map(idOf)).toEqual([1, 3]);
    // Author 1 wrote the notes 1 and 2, and author 3 the note 4: 2 and 4 are archived.
    const byAuthor: Record<string, number[]> = { 1: [1], 3: [] };
    for (const v of vectorsOf('notesByAuthor')) expect((v.expectedResult as unknown[]).map(idOf)).toEqual(byAuthor[String(v.input.authorId)]);
  });

  it("a relation batch applies its where and the target's default filter", () => {
    for (const v of vectorsOf('usersWithFilteredRelations')) {
      const users = v.expectedResult as Array<Record<string, unknown[]>>;
      const ids = (rel: string) => users.map((u) => u[rel].map(idOf));
      expect(ids('livePosts')).toEqual([[10], [12], []]);
      expect(ids('notes')).toEqual([[1], [3], []]);
      expect(ids('latestNote')).toEqual([[1], [3], []]);
    }
  });
});

// @verifies MODEL-3
describe('conformance corpus: filtered writes', () => {
  type State = { query: string; rows: Array<{ id: { $bigint: string }; body: string }> }[];
  const seed: [number, string][] = [[1, 'n1'], [2, 'n2 archived'], [3, 'n3'], [4, 'n4 archived']];
  const notesOf = (v: Vector) =>
    ((v as unknown as { expectedDbState: State }).expectedDbState[0].rows).map((r) => [idOf(r), r.body]);
  const vectorOf = (entry: string, input: Record<string, unknown>) =>
    vectorsOf(entry).filter((v) => JSON.stringify(v.input) === JSON.stringify(input));

  const vectorOfCase = (entry: string, body: string) =>
    vectorsOf(entry).filter((v) => (v.input as { rows: Array<{ body: string }> }).rows[0].body === body);

  it('holds every filtered write on all three dialects', () => {
    for (const entry of ['renameNote', 'removeNote', 'removeNotes', 'renameNotes', 'renameNotesReturning']) {
      expect(new Set(vectorsOf(entry).map((v) => v.dialect))).toEqual(new Set(['mysql', 'postgres', 'sqlite']));
    }
  });

  it('a single UPDATE / DELETE writes only the rows the default filter admits', () => {
    for (const v of vectorOf('renameNote', { body: 'renamed', id: 2 })) expect(notesOf(v)).toEqual(seed);
    for (const v of vectorOf('renameNote', { body: 'renamed', id: 1 })) expect(notesOf(v)[0]).toEqual([1, 'renamed']);
    for (const v of vectorOf('removeNote', { id: 2 })) expect(notesOf(v)).toEqual(seed);
  });

  it('a batch DELETE / UPDATE writes only the rows the default filter admits', () => {
    // By the ids it is given: the notes 2 and 4 are archived, and stay.
    const left: Record<string, number[]> = { '1,2': [2, 3, 4], '2,3,4': [1, 2, 4] };
    for (const v of vectorsOf('removeNotes')) expect(notesOf(v).map(([id]) => id)).toEqual(left[String(v.input.ids)]);
    // Each note takes the text it is given, but the archived ones.
    for (const v of vectorsOf('renameNotes')) {
      const given = new Map((v.input as { rows: { id: number; body: string }[] }).rows.map((r) => [r.id, r.body]));
      expect(notesOf(v)).toEqual(seed.map(([id, body]) => [id, body.endsWith(' archived') ? body : (given.get(id) ?? body)]));
    }
  });

  it('a batch UPDATE that writes the primary key gives back the new keys of the rows it wrote, and no other', () => {
    const of = (body: string) => vectorOfCase('moveNotes', body);
    const keysOf = (v: Vector) => (v.expectedResult as { values: Array<Array<{ $bigint: string }>> }).values.map(([k]) => Number(k.$bigint));
    // [given by the first record, the keys given back, the notes after]
    const cases: [string, number[], [number, string][]][] = [
      ['a1', [1], [[1, 'a1'], [2, 'n2 archived'], [3, 'n3'], [4, 'n4 archived']]],
      ['b1', [11, 13], [[2, 'n2 archived'], [4, 'n4 archived'], [11, 'b1'], [13, 'b2']]],
      ['c1', [1, 13], [[1, 'c1'], [2, 'n2 archived'], [4, 'n4 archived'], [13, 'c2']]],
      ['d1', [1, 13], [[1, 'd1'], [2, 'n2 archived'], [4, 'n4 archived'], [13, 'd2']]],
    ];
    for (const [body, keys, notes] of cases) {
      expect(of(body).map((v) => v.dialect).sort(), body).toEqual(['mysql', 'postgres', 'sqlite']);
      for (const v of of(body)) {
        expect(keysOf(v), `${body} ${v.dialect}`).toEqual(keys);
        expect(notesOf(v), `${body} ${v.dialect}`).toEqual(notes);
      }
    }
  });

  it('a batch UPDATE with returning gives back only the keys of the rows it wrote', () => {
    for (const v of vectorsOf('renameNotesReturning')) {
      expect(notesOf(v), v.dialect).toEqual([[1, 'one'], [2, 'n2 archived'], [3, 'three'], [4, 'n4 archived']]);
      expect(v.expectedResult, v.dialect).toEqual({ key: ['id'], values: [[{ $bigint: '1' }], [{ $bigint: '3' }]] });
    }
  });
});
