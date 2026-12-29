/**
 * WS7a (#30) — the TS reference conformance runner (the multi-language baseline).
 *
 * This is the "TS runner green" bar of the conformance harness: it loads the FROZEN vector corpus
 * (`conformance/vectors/*.json`, generated from the declarations by `conformance/gen-vectors.ts`)
 * and re-runs the live pipeline — decorated models + declared endpoints → `emitBehaviorModule` →
 * `bc generate` → `bindTyped(leafHandlers(ctx))` → SQLite / live PostgreSQL / live MySQL — against
 * every vector, asserting the identical statements (render axis), the identical materialized result
 * and DB state (exec axis), the identical typed throw (guard axis) and the identical dialect
 * primitive (dialect axis).
 *
 * ## Not faked
 *
 * The corpus is captured from that pipeline, and this runner RE-DERIVES it and asserts equality —
 * a genuine round-trip, not a stubbed pass. The drift gate below also proves the on-disk corpus is
 * exactly what the current declarations + emitter + bc produce.
 *
 * ## Content, never counts (#154, the #150 lesson)
 *
 * #150 was a real defect — typed-native relation ops returned children as EMPTY STRUCTS — and every
 * test passed it because conformance only ever compared ROW COUNTS. So the relation assertions here
 * are field-level (`checkRelationContent`), and the last describe block is a NEGATIVE CONTROL: it
 * reconstructs the #150 symptom out of the frozen expected value and proves the checker rejects it.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORPUS_VERSION,
  checkRelationContent,
  closeLiveConnections,
  everyCase,
  runVector,
  type ExecVector,
  type Suite,
} from '../../conformance/harness';
import { checkCorpus } from '../../conformance/gen-vectors';

const VECTORS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'conformance', 'vectors');

function loadSuites(): Suite[] {
  return readdirSync(VECTORS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(VECTORS_DIR, f), 'utf8')) as Suite);
}

const suites = loadSuites();
const execVectors = suites.flatMap((s) => s.vectors).filter((v): v is ExecVector => v.kind === 'exec');
const relationVectors = execVectors.filter((v) => v.relationFields !== undefined);

afterAll(closeLiveConnections);

// @verifies GEN-15
describe('WS7a conformance — the frozen corpus itself', () => {
  it('the on-disk corpus is byte-true to the current pipeline (drift gate)', async () => {
    // If this fails: the declarations, the emitter, `makesql` or bc changed. Regenerate with
    //   npx vitest run --config conformance/vitest.config.ts
    // review the diff, and re-commit.
    expect(await checkCorpus()).toEqual([]);
  }, 1_200_000); // it captures every vector again: how long that takes is no part of what it checks

  it('every suite declares the supported corpus version (fail-closed)', () => {
    expect(suites.length).toBeGreaterThan(0);
    for (const s of suites) expect(s.corpusVersion).toBe(CORPUS_VERSION);
  });
});

// The names of the tests below each say one database. `conformance-marks.test.ts` holds this list to the vectors.
// @verifies COL-5-01, COND-1-01, COND-1-02, COND-3, COND-3-01, COND-4-01, COND-5-01, COND-6, COND-9, COND-11, CONF-1-01, CR-018-01, CRUD-1, CRUD-1-01, CRUD-1-02, CRUD-5-01, CRUD-6-01, CRUD-7-01, CRUD-8-01, FR-001-01, FR-001-03, FR-001-04, FR-001-05, FR-001-06, FR-002-01, FR-002-02, FR-002-03, FR-002-04, FR-002-05, FR-002-06, FR-002-07, FR-002-08, FR-002-09, FR-002-10, FR-003-01, FR-003-03, FR-009-01, FR-009-02, FR-009-03, FR-009-04, FR-009-05, FR-011-01, FR-011-02, FR-013-01, FR-017-02, FR-019-01, FR-019-03, FR-021-01, FR-021-02, FR-022-02, FR-024-01, FR-024-02, FR-024-03, FR-024-04, FR-024-05, FR-024-06, FR-025-01, FR-025-02, FR-025-03, FR-025-05, FR-025-06, FR-025-07, FR-026-01, FR-026-02, FR-026-03, FR-027-01, FR-027-02, FR-027-03, FR-028-01, FR-028-02, FR-028-03, FR-028-04, FR-028-05, FR-029-01, FR-029-02, FR-030-01, FR-030-04, FR-030-05, FR-030-06, FR-030-07, FR-030-10, FR-031-01, FR-031-02, FR-031-03, FR-031-04, FR-031-05, FR-031-06, FR-031-07, FR-035-01, FR-035-02, FR-035-03, FR-038-01, FR-038-02, GEN-2-01, GEN-4-01, GEN-12-02, GEN-12-5, GEN-15-01, GEN-19-02, MODEL-2-01, MODEL-3-01, QM-1-01, RAW-1-01, REL-1-01, REL-2-01, REL-3-01, REL-8-01, WRITE-1-01, FR-001-02, FR-004-01, FR-004-03, FR-030-02, FR-030-03, FR-030-08, MODEL-3-1, RAW-2-3, SEC-1, COL-8-01, COND-10-01, COND-10-1, COND-12, COND-14, COND-2, COND-6-01, COND-7-01, COND-8, COND-8-01, CRUD-2-01, CRUD-3, CRUD-4, CRUD-5-1, CRUD-8, GEN-1-01, GEN-12-01, GEN-12-3, GEN-16-01, GEN-5-01, MODEL-3, QM-1, QM-1-02, SQL-1, SQL-2, COL-9, FR-014-03, MODEL-2-02
describe('WS7a conformance — the declared endpoints over the frozen vector corpus', () => {
  for (const suite of suites) {
    describe(`suite: ${suite.suite} (${suite.vectors.length} vectors)`, () => {
      for (const v of suite.vectors) {
        it(`${v.kind}: ${v.name}`, async () => {
          const r = await runVector(v);
          expect(r.ok, r.detail).toBe(true);
        }, 60_000);
      }
    });
  }
});

// ── §10: the SAME declaration + input yields the SAME result on every dialect ─────────────────

// @verifies CONF-1
describe('WS7a conformance — dialect invariance (§10), re-asserted from the frozen corpus', async () => {
  const differs = new Set((await everyCase()).exec.filter((c) => c.differs !== undefined).map((c) => c.id));
  const byCase = new Map<string, ExecVector[]>();
  for (const v of execVectors) byCase.set(v.case, [...(byCase.get(v.case) ?? []), v]);

  it('every exec case is captured on all three dialects', () => {
    expect(byCase.size).toBeGreaterThan(0);
    for (const [id, vs] of byCase) {
      expect(vs.map((v) => v.dialect).sort(), `case '${id}'`).toEqual(['mysql', 'postgres', 'sqlite']);
    }
  });

  for (const [id, vs] of [...byCase].filter(([id]) => !differs.has(id))) {
    // A write's driver counters are dialect-specific (`lastInsertRowid`), so a write case's
    // invariant is its resulting DB STATE; a read's is the whole materialized result.
    const isWrite = vs[0].expectedDbState !== undefined;
    it(`case '${id}': ${isWrite ? 'DB state' : 'result'} is identical on every database`, () => {
      const key = (v: ExecVector): string => JSON.stringify(isWrite ? v.expectedDbState : v.expectedResult);
      for (const v of vs) expect(key(v), `${v.dialect} diverged`).toBe(key(vs[0]));
    });
  }
});

// ── Content-level relation assertions: a row count is NOT a check (#150) ──────────────────────

// @verifies REL-2
describe('WS7a conformance — relation CONTENT (#150: a count-only assertion is not an assertion)', () => {
  it('the corpus actually carries relation-bearing vectors (else there is nothing to check)', () => {
    expect(relationVectors.length).toBeGreaterThan(0);
    // Both nesting shapes must be covered: a hasMany list and a belongsTo single child.
    const paths = new Set(relationVectors.flatMap((v) => Object.keys(v.relationFields!)));
    expect(paths).toContain('posts');
    expect(paths).toContain('posts.tags');
    expect(paths).toContain('author');
  });

  for (const v of relationVectors) {
    it(`${v.name}: every nested child carries its declared FIELDS (not just a count)`, () => {
      expect(checkRelationContent(v.expectedResult, v.relationFields!)).toEqual([]);
    });
  }

  it('the frozen values are concrete, not placeholders — a two-level graph reads end to end', () => {
    const v = relationVectors.find((x) => x.entry === 'usersWithPosts' && x.dialect === 'sqlite');
    expect(v, 'the two-level relation vector is missing from the corpus').toBeDefined();
    // An integer column is behavior-contracts' `int`. The corpus is the CROSS-LANGUAGE artifact, so it
    // carries one as the portable `{$bigint}` tag rather than a JSON number a JS reader would round.
    expect(v!.expectedResult).toEqual([
      {
        id: { $bigint: '1' },
        name: 'Ada',
        posts: [
          {
            id: { $bigint: '10' },
            author_id: { $bigint: '1' },
            title: 'a1',
            status: 'live',
            created_at: '2026-02-01',
            tags: [
              { id: { $bigint: '100' }, post_id: { $bigint: '10' }, label: 'greeting' },
              { id: { $bigint: '101' }, post_id: { $bigint: '10' }, label: 'first' },
            ],
          },
          { id: { $bigint: '11' }, author_id: { $bigint: '1' }, title: 'a2', status: 'draft', created_at: '2026-03-01', tags: [] },
        ],
      },
      {
        id: { $bigint: '2' },
        name: 'Bob',
        posts: [
          {
            id: { $bigint: '12' },
            author_id: { $bigint: '2' },
            title: 'b1',
            status: 'live',
            created_at: '2026-01-15',
            tags: [{ id: { $bigint: '102' }, post_id: { $bigint: '12' }, label: 'world' }],
          },
        ],
      },
      { id: { $bigint: '3' }, name: 'Cy', posts: [] },
    ]);
  });
});

// ── Date-time relation keys keep what is below the millisecond ────────────────────────────────

// @verifies REL-1
describe('WS7a conformance — date-time relation keys that differ only in milliseconds and below', () => {
  type Row = { id: { $bigint: string }; bookings: { id: { $bigint: string } }[]; roomBookings: { id: { $bigint: string } }[] };
  const vectors = relationVectors.filter((v) => v.entry === 'slotsWithBookings');

  it('is captured on all three dialects', () => {
    expect(vectors.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  });

  for (const v of vectors) {
    it(`${v.dialect}: each parent gets the rows of its own key`, () => {
      const slots = v.expectedResult as unknown as Row[];
      const ids = (rows: { id: { $bigint: string } }[]) => rows.map((r) => r.id.$bigint);
      expect(slots.map((s) => ids(s.bookings))).toEqual([['11'], ['12'], ['13']]);
      expect(slots.map((s) => ids(s.roomBookings))).toEqual([['11'], ['12'], ['13']]);
    });
  }
});

// ── NEGATIVE CONTROL: rebuild the #150 symptom and prove the checker rejects it ───────────────

// @verifies GEN-2
describe('WS7a conformance — the relation content checker CATCHES the #150 defect', () => {
  const source = (): ExecVector => {
    const v = relationVectors.find((x) => x.entry === 'usersWithPosts' && x.dialect === 'sqlite');
    if (v === undefined) throw new Error('the two-level relation vector is missing from the corpus');
    return v;
  };

  /** Deep-map every object at the relation `path` of a frozen expected value. */
  const mapChildren = (rows: unknown, path: readonly string[], f: (c: Record<string, unknown>) => unknown): unknown =>
    (rows as Record<string, unknown>[]).map((row) => {
      const [seg, ...rest] = path;
      const child = row[seg];
      const next = Array.isArray(child)
        ? rest.length === 0
          ? child.map((c) => f(c as Record<string, unknown>))
          : mapChildren(child, rest, f)
        : child === null
          ? null
          : rest.length === 0
            ? f(child as Record<string, unknown>)
            : mapChildren([child], rest, f);
      return { ...row, [seg]: next };
    });

  it('EMPTY child structs (the exact #150 symptom) FAIL — a row count would still have passed', () => {
    const v = source();
    const broken = mapChildren(v.expectedResult, ['posts'], () => ({}));
    // The count is untouched: 2 + 1 + 0 posts, exactly as the good value has.
    const count = (rows: unknown): number => (rows as { posts: unknown[] }[]).reduce((n, r) => n + r.posts.length, 0);
    expect(count(broken)).toBe(count(v.expectedResult));
    // ...and yet the content check rejects it.
    expect(checkRelationContent(broken, v.relationFields!).length).toBeGreaterThan(0);
  });

  it('a child with the right SHAPE but all-null values FAILS', () => {
    const v = source();
    const nulled = mapChildren(v.expectedResult, ['posts', 'tags'], (c) =>
      Object.fromEntries(Object.keys(c).map((k) => [k, null])),
    );
    const problems = checkRelationContent(nulled, v.relationFields!);
    expect(problems.join('\n')).toMatch(/field '(id|post_id|label)' is absent\/null in EVERY child/);
  });

  it('a DROPPED field on one child FAILS (the shape contract is exact, not a subset)', () => {
    const v = source();
    const dropped = mapChildren(v.expectedResult, ['posts', 'tags'], (c) => {
      const { label: _label, ...rest } = c;
      return rest;
    });
    expect(checkRelationContent(dropped, v.relationFields!).join('\n')).toMatch(/fields \{id, post_id\} != declared/);
  });

  it('a relation that materialized NOTHING anywhere FAILS (an all-empty graph is not evidence)', () => {
    const v = source();
    const emptied = (v.expectedResult as Record<string, unknown>[]).map((r) => ({ ...r, posts: [] }));
    expect(checkRelationContent(emptied, v.relationFields!).join('\n')).toMatch(/no child object materialized/);
  });

  it('the UNMODIFIED frozen value passes (the checker is not vacuously failing)', () => {
    const v = source();
    expect(checkRelationContent(v.expectedResult, v.relationFields!)).toEqual([]);
  });
});
