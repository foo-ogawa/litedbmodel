// @verifies FR-035-03
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ExecVector } from '../../conformance/harness';

const { vectors } = JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors/exec.json'), 'utf8')) as { vectors: ExecVector[] };
const big = (digits: string) => ({ $bigint: digits });

// Hand-derived from the seed. Preserve the distinction between bigint, number, text and null.
const expected: Record<string, ExecVector['expectedResult']> = {
  'messageStats: count and bound each sender and recipient group': [
    { from_box: 'x', to_box: 'a', n: big('3'), first_at: big('1766800000000'), last_at: big('1766800004000') },
    { from_box: 'x', to_box: 'b', n: big('1'), first_at: big('1766800003000'), last_at: big('1766800003000') },
    { from_box: 'y', to_box: 'a', n: big('1'), first_at: big('1766800002000'), last_at: big('1766800002000') },
  ],
  'readStats: exclude null read times before counting': [
    { to_box: 'a', n: big('2') },
    { to_box: 'b', n: big('1') },
  ],
  'messageStats: no group after the last message': [],
  'messageBounds: count and bound all messages': [
    { n: big('5'), first_at: big('1766800000000'), last_at: big('1766800004000') },
  ],
  'messageBounds: zero count and null bounds without messages': [
    { n: big('0'), first_at: null, last_at: null },
  ],
  'authorReport: a query with arguments, a condition, an order and a page': [
    { author_id: big('1'), author: 'Ada', posts: big('2'), statuses: big('2'), total: big('4'), first_at: '2026-02-01' },
    { author_id: big('2'), author: 'Bob', posts: big('1'), statuses: big('1'), total: big('1'), first_at: '2026-01-15' },
  ],
};

it.each(Object.keys(expected))('%s', (name) => {
  const found = vectors.filter((v) => v.case === name);
  expect(found.map((v) => v.dialect).sort()).toEqual(['mysql', 'postgres', 'sqlite']);
  for (const v of found) expect(v.expectedResult).toStrictEqual(expected[name]);
});
