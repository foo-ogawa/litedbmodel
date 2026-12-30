// @verifies FR-009-01, FR-009-02, FR-009-03, FR-009-04, FR-009-05
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
const int = (n: number) => ({ $bigint: String(n) });
const ids = (...keys: number[]) => ({ key: ['id'], values: keys.map((n) => [int(n)]) });

it.each(['sqlite', 'postgres', 'mysql'])('returned primary keys [%s]', (dialect) => {
  const cases = new Map<string, ExecVector>();
  for (const v of vectors) if (v.dialect === dialect) cases.set(v.case, v);
  function get(name: string): ExecVector {
    const v = cases.get(name);
    if (!v) throw new Error(`Missing ${name} [${dialect}]`);
    return v;
  }

  // An ordinary insert returns nothing and sends no key lookup.
  for (const name of ['createPost: INSERT persists', 'createTags: batch INSERT persists (one statement for N records)']) {
    const v = get(name);
    expect(v.expectedResult, name).toBeNull();
    const statements = v.expectedStatements.map((s) => s.sql);
    expect(statements.length, name).toBeGreaterThan(0);
    for (const sql of statements) {
      expect(sql, name).not.toMatch(/\bRETURNING\b|\bLAST_INSERT_ID\s*\(|\bLAST_INSERT_ROWID\s*\(|^\s*SELECT\b/i);
    }
  }

  // Check the whole value, including key names and tuple widths.
  const returned = (name: string, expected: unknown) => expect(get(name).expectedResult, name).toStrictEqual(expected);
  returned('createPostReturning: INSERT … RETURNING returns the written row (client-supplied PK)', ids(14));
  returned('createDoc: INSERT … RETURNING on a STRING primary key returns the written row', {
    key: ['doc_id'], values: [['22222222-2222-2222-2222-222222222222']],
  });
  returned('createLine: INSERT … RETURNING on a COMPOSITE primary key returns the written row', {
    key: ['order_id', 'line_no'], values: [[int(10), int(2)]],
  });
  returned('createTagsReturning: batch INSERT … RETURNING returns every created row', ids(105, 106));

  // The existing email belongs to account 1. The proposed key 9 is not the updated key.
  returned('saveAccountReturning: the key of the row an upsert updates', { key: ['account_id'], values: [[int(1)]] });
  returned('saveTagsReturning: the keys of a row updated and of a row inserted', ids(100, 103));
  returned('createNewTagsReturning: a duplicate of a batch INSERT … DO NOTHING returns no row', ids(103, 104));

  returned('relabelTagsReturning: batch UPDATE … RETURNING returns every updated row', ids(100, 102));
  returned('removeTagsReturning: batch DELETE … RETURNING returns every removed row', ids(100, 101));
});
