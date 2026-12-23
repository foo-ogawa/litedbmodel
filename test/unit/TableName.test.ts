/** What a model may name as its table, and the names a statement makes from it. */
import { expect, it } from 'vitest';
import { keyNames, selectOf, tableOf } from '../../src/drivers/types';

it.each([
  ['t', 't', 't'],
  ['s.t', 's.t', 't'],
  ['d.s.t', 'd.s.t', 't'],
  ['t x', 't', 'x'],
  ['s.t AS x', 's.t', 'x'],
  ['s.t as "x y"', 's.t', '"x y"'],
  ['"my t"', '"my t"', '"my t"'],
  ['"s.1"."a""b"', '"s.1"."a""b"', '"a""b"'],
  ['`my t` x', '`my t`', 'x'],
  ['', '', ''],
])('%s', (name, table, ref) => {
  expect(tableOf(name)).toEqual({ table, ref });
});

it('the keys of a join have names an identifier can have', () => {
  expect(keyNames('t', ['a', 'b'])).toEqual({ alias: '_unnest_t', columns: ['_unnest_t_a', '_unnest_t_b'] });
  expect(keyNames('"my t"', ['"a b"'])).toEqual({ alias: '_unnest__my_t_', columns: ['_unnest__my_t___a_b_'] });
});

it('only the `*` of a SELECT list is that of the table', () => {
  expect(selectOf('t', '*')).toBe('t.*');
  expect(selectOf('t', 'a, * , b * 2 AS c, COUNT(*) AS n')).toBe('a, t.* , b * 2 AS c, COUNT(*) AS n');
  expect(selectOf('t', 'a, b')).toBe('a, b');
});
