/** A value that is not of the type of its column fails with the column and the type that came. */
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { DBModel, column, model } from '../../src';

@model('t')
class Cells extends DBModel {
  @column.bigint() count?: bigint;
  @column.boolean() active?: boolean;
  @column.datetime() at?: string;
}

const failure = (cells: Record<string, unknown>): unknown => {
  try {
    Object.assign(new Cells(), cells).typeCastFromDB();
  } catch (e) {
    return e;
  }
  throw new Error('it did not fail');
};

// @verifies SEC-4
describe('the failure of a conversion', () => {
  it.each([
    [{ count: 'MARK-7391' }, "materialize int 'count': driver returned a non-integer string", 'MARK'],
    [{ count: 7391.5 }, "materialize int 'count': driver returned a non-integer number", '7391'],
    [{ count: 2 ** 60 }, "materialize int 'count': driver returned an UNSAFE JS number", String(2 ** 60)],
    [{ count: 2n ** 63n }, "materialize int 'count': the value is outside the i64 range", String(2n ** 63n)],
    [{ active: 'MARK-7391' }, "materialize bool 'active': unexpected driver JS type string", 'MARK'],
    [{ at: 7391 }, "materialize date 'at': unexpected driver JS type number", '7391'],
  ])('%o', (cells, message, value) => {
    const e = failure(cells);
    expect(String(e)).toContain(message);
    expect(inspect(e)).not.toContain(value);
  });
});
