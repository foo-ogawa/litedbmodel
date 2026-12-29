/**
 * The marks of the two runners of the corpus against the `verifies` of its vectors: each runner names exactly the
 * conditions its vectors show, and each condition has a vector on PostgreSQL, MySQL and SQLite. No database is used.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DialectName } from '../../src/scp/dialect';

const ROOT = join(__dirname, '../..');
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
type Vector = { dialect: DialectName; verifies?: string[] };
const vectorsOf = (file: string): Vector[] => (JSON.parse(read(file)) as { vectors: Vector[] }).vectors;

/** The conditions the design gives to fewer than the three databases, with those it gives them to. */
const NOT_ON_ALL_THREE: Readonly<Record<string, readonly DialectName[]>> = {};

/** The ids of every mark line in `text`, whatever language it is for. */
const marked = (text: string): string[] =>
  [...text.matchAll(/^\/\/ @verifies(?:\([a-z]+\))? (.+)$/gm)].flatMap(([, ids]) => ids.split(',').map((id) => id.trim()));

/** The mark directly above the `describe` that runs every vector in TypeScript. */
function markOfTheVectorsTest(): string[] {
  const lines = read('test/scp/conformance-vectors.test.ts').split('\n');
  const at = lines.findIndex((l) => l.startsWith("describe('WS7a conformance — the declared endpoints"));
  expect(at).toBeGreaterThan(0);
  return marked(lines[at - 1]);
}

const RUNNERS = [
  {
    runner: 'test/scp/conformance-vectors.test.ts (TypeScript)',
    marks: markOfTheVectorsTest,
    vectors: () => readdirSync(join(ROOT, 'conformance/vectors')).filter((f) => f.endsWith('.json')).flatMap((f) => vectorsOf(`conformance/vectors/${f}`)),
  },
  {
    runner: 'conformance/livedb-run.ts (the other languages)',
    marks: () => marked(read('conformance/livedb-run.ts')),
    vectors: () => vectorsOf('conformance/vectors-livedb/livedb.json'),
  },
];

// @verifies FR-003-03
it('a read has the same statement and rows whether or not its model declares relations', () => {
  type Read = Vector & { entry: string; expectedStatements: unknown; expectedResult: unknown };
  const of = (entry: string): object[] =>
    (vectorsOf('conformance/vectors-livedb/livedb.json') as Read[]).filter((v) => v.entry === entry).map((v) => ({ dialect: v.dialect, statements: v.expectedStatements, rows: v.expectedResult }));
  expect(of('members')).toHaveLength(3);
  expect(of('members')).toEqual(of('plainMembers'));
});

// @verifies GEN-15
describe.each(RUNNERS)('the marks of $runner', ({ marks, vectors }) => {
  const shown = new Map<string, Set<DialectName>>();
  for (const v of vectors()) {
    for (const id of v.verifies ?? []) shown.set(id, (shown.get(id) ?? new Set()).add(v.dialect));
  }

  it('name the conditions of the vectors, no more and no fewer, each once', () => {
    const ids = marks();
    expect(ids.length).toBeGreaterThan(0);
    expect({
      markedWithoutAVector: ids.filter((id) => !shown.has(id)),
      shownWithoutAMark: [...shown.keys()].filter((id) => !ids.includes(id)),
      markedTwice: ids.filter((id, i) => ids.indexOf(id) !== i),
    }).toEqual({ markedWithoutAVector: [], shownWithoutAMark: [], markedTwice: [] });
  });

  it('have a vector of each condition on every database of its design', () => {
    const missing = [...shown].flatMap(([id, on]) =>
      (NOT_ON_ALL_THREE[id] ?? (['postgres', 'mysql', 'sqlite'] as const)).filter((d) => !on.has(d)).map((d) => `${id}: no vector on ${d}`),
    );
    expect(missing).toEqual([]);
  });
});
