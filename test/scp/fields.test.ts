/** The functions generated code reads its rows with, and the two that take a single row. */
import { describe, it, expect } from 'vitest';
import { ExprFailure } from 'behavior-contracts/runtime';
import {
  stringField, optString, intField, optInt, int64Field, optInt64, floatField, optFloat, boolField, optBool,
  intBoolField, optIntBool, numericTextField, optNumericText, stringListField, intListField, optIntList, atMostOneRow, exactlyOneRow, limitConcurrency,
} from '../../src/scp';

const step = { node: 'n0', path: 'result' };
const failureOf = (fn: () => unknown): ExprFailure => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ExprFailure);
    return e as ExprFailure;
  }
  throw new Error('did not fail');
};

describe('a column of a declared type', () => {
  it('returns a value that has the declared form, and converts the ones behavior-contracts converts', () => {
    expect(stringField(step, 'a', 'c')).toBe('a');
    expect(intField(step, 7n, 'c')).toBe(7n);
    expect(intField(step, 7, 'c')).toBe(7n);
    expect(int64Field(step, 2n ** 63n - 1n, 'c')).toBe(2n ** 63n - 1n);
    expect(floatField(step, 1.5, 'c')).toBe(1.5);
    expect(floatField(step, 2n, 'c')).toBe(2);
    expect(boolField(step, false, 'c')).toBe(false);
  });

  it('reads an integer as a boolean: every value but 0 is true', () => {
    expect([0n, 1n, 2n, -1n, 0, 1, true, false].map((v) => intBoolField(step, v, 'c'))).toEqual([false, true, true, true, false, true, true, false]);
    expect(failureOf(() => intBoolField(step, 'yes', 'c')).message).toBe("node 'n0': result.c: expected bool, got string");
  });

  it('gives null for a NULL only when the column is nullable', () => {
    const optional = [optString, optInt, optInt64, optFloat, optBool, optIntBool, optNumericText];
    expect(optional.map((read) => read(step, null, 'c'))).toEqual(optional.map(() => null));
    expect(optIntList(step, null, 'c')).toBeNull();
    const required = [stringField, intField, int64Field, floatField, boolField, intBoolField, numericTextField];
    for (const read of required) expect(failureOf(() => read(step, null, 'c')).code).toBe('TYPE_MISMATCH');
  });

  // @verifies FR-404
  it('names the step, the row and the column in a failure, never the value', () => {
    const rows = [{ id: 1n }, { id: 'secret' }];
    const wrong = failureOf(() => intField(step, rows[1].id, 'id', rows, rows[1]));
    expect(wrong.message).toBe("node 'n0': result[1].id: expected int, got string");
    expect(wrong.detail).toMatchObject({ kind: 'typeMismatch', model: 'n0', field: 'result[1].id', expectedType: 'int', actualWireType: 'string' });
    const missing = failureOf(() => stringField(step, undefined, 'name', rows, rows[0]));
    expect([missing.code, missing.message]).toEqual(['MISSING_PROP', "node 'n0': result[0]: missing property .name"]);
  });

  it('rejects a BIGINT UNSIGNED outside bc\'s int', () => {
    expect(failureOf(() => int64Field(step, 2n ** 63n, 'c')).message).toContain('expected int within i64');
    expect(failureOf(() => optInt64(step, 2n ** 64n - 1n, 'c')).message).toContain('expected int within i64');
  });

  it('checks every element of an array column', () => {
    expect(intListField(step, [1, 2n], 'c')).toEqual([1n, 2n]);
    expect(stringListField(step, [], 'c')).toEqual([]);
    expect(failureOf(() => stringListField(step, ['a', 1n], 'c')).message).toBe("node 'n0': result.c[1]: expected string, got int");
    expect(failureOf(() => stringListField(step, '{a}', 'c')).message).toBe("node 'n0': result.c: expected arr, got string");
  });
});

describe('a single row', () => {
  const outcome = (fn: () => unknown) => { const e = failureOf(fn); return [e.code, e.message]; };

  it('none or one', () => {
    expect(atMostOneRow(step, [])).toBeNull();
    expect(atMostOneRow(step, ['a'])).toBe('a');
    expect(outcome(() => atMostOneRow(step, ['a', 'b']))).toEqual(['OP_FAILED', "node 'n0': result: expected at most 1 row, got more"]);
  });

  it('always one', () => {
    expect(exactlyOneRow(step, ['a'])).toBe('a');
    expect(outcome(() => exactlyOneRow(step, ['a', 'b']))).toEqual(['OP_FAILED', "node 'n0': result: expected 1 row, got more"]);
    expect(outcome(() => exactlyOneRow(step, []))).toEqual(['OP_FAILED', "node 'n0': result: expected 1 row, got none (the row may have been written)"]);
  });
});

describe('limitConcurrency', () => {
  it('starts in order, never more than the limit at once, and goes on after a failure', async () => {
    const limited = limitConcurrency(16);
    let running = 0;
    let most = 0;
    const started: number[] = [];
    const results = Array.from({ length: 40 }, (_, i) => limited(async () => {
      started.push(i);
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, i % 3));
      running--;
      if (i === 5 || i === 2) throw new Error(`task ${i}`);
      return i;
    }));
    const settled = await Promise.allSettled(results);
    expect(most).toBe(16);
    expect(started).toEqual(Array.from({ length: 40 }, (_, i) => i));
    expect(settled.flatMap((s, i) => (s.status === 'rejected' ? [i] : []))).toEqual([2, 5]);
  });

  it('raises no unhandledRejection for a task that fails before it is awaited', async () => {
    const seen: unknown[] = [];
    const listener = (e: unknown): void => void seen.push(e);
    process.on('unhandledRejection', listener);
    try {
      const limited = limitConcurrency(2);
      const slow = limited(() => new Promise((r) => setTimeout(r, 20)));
      const failing = limited(async () => { throw new Error('early'); });
      await slow;
      await expect(failing).rejects.toThrow('early');
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});
