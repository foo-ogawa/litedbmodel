/** The functions generated code reads its rows with, and the two that take a single row. */
import { describe, it, expect } from 'vitest';
import { ExprFailure } from 'behavior-contracts/runtime';
import {
  stringField, optString, intField, optInt, int64Field, optInt64, floatField, optFloat, boolField, optBool,
  intBoolField, optIntBool, numericTextField, optNumericText, listField, optList, atMostOneRow, exactlyOneRow, limitConcurrency, RowCountError,
} from '../../src/scp';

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
  it('returns a value that has the declared form, and converts the same value in another form', () => {
    expect(stringField('a', 'M', 'c')).toBe('a');
    expect(intField(7n, 'M', 'c')).toBe(7n);
    expect(intField(7, 'M', 'c')).toBe(7n);
    expect(int64Field(2n ** 63n - 1n, 'M', 'c')).toBe(2n ** 63n - 1n);
    expect(floatField(1.5, 'M', 'c')).toBe(1.5);
    expect(floatField(2n, 'M', 'c')).toBe(2);
    expect(boolField(false, 'M', 'c')).toBe(false);
  });

  it('reads an integer as a boolean: every value but 0 is true', () => {
    expect([0n, 1n, 2n, -1n, 0, 1, true, false].map((v) => intBoolField(v, 'M', 'c'))).toEqual([false, true, true, true, false, true, true, false]);
    expect(failureOf(() => intBoolField('yes', 'M', 'c')).message).toBe("node 'M': c: expected bool, got string");
  });

  it('gives null for a NULL only when the column is nullable', () => {
    const optional = [optString, optInt, optInt64, optFloat, optBool, optIntBool, optNumericText];
    expect(optional.map((read) => read(null, 'M', 'c'))).toEqual(optional.map(() => null));
    const required = [stringField, intField, int64Field, floatField, boolField, intBoolField, numericTextField];
    for (const read of required) expect(failureOf(() => read(null, 'M', 'c')).code).toBe('TYPE_MISMATCH');
  });

  // @verifies FR-404
  it('names the row, the column and the declared type in a failure, never the value', () => {
    const wrong = failureOf(() => optInt('secret', 'User', 'id'));
    expect(wrong.message).toBe("node 'User': id: expected opt(int), got string");
    expect(wrong.detail).toMatchObject({ kind: 'typeMismatch', model: 'User', field: 'id', expectedType: 'opt(int)', actualWireType: 'string' });
    const absent = failureOf(() => stringField(undefined, 'User', 'name'));
    expect([absent.code, absent.message]).toEqual(['MISSING_PROP', "node 'User': name: required field is absent"]);
    expect(absent.detail).toMatchObject({ kind: 'missingField', model: 'User', field: 'name', expectedType: 'string' });
  });

  it('rejects a BIGINT UNSIGNED outside bc\'s int', () => {
    expect(failureOf(() => int64Field(2n ** 63n, 'M', 'c')).message).toContain('expected int within i64');
    expect(failureOf(() => optInt64(2n ** 64n - 1n, 'M', 'c')).message).toContain('expected opt(int) within i64');
  });

  it('gives an array column as it is, for its elements to be read one by one', () => {
    const list = [1, 2n];
    expect(listField(list, 'M', 'c')).toBe(list);
    expect(optList(list, 'M', 'c')).toBe(list);
    expect(optList(null, 'M', 'c')).toBeNull();
    expect(failureOf(() => listField('{a}', 'M', 'c')).message).toBe("node 'M': c: expected arr, got string");
  });
});

describe('a single row', () => {
  const problem = (text: string) => new RowCountError(text);
  const a = { id: 1n };

  it('none or one', () => {
    expect(atMostOneRow([])).toBeNull();
    expect(atMostOneRow([a])).toBe(a);
    expect(() => atMostOneRow([a, a])).toThrow(problem('expected at most 1 row, got more'));
  });

  it('always one', () => {
    expect(exactlyOneRow([a])).toBe(a);
    expect(() => exactlyOneRow([a, a])).toThrow(problem('expected 1 row, got more'));
    expect(() => exactlyOneRow([])).toThrow(problem('expected 1 row, got none (the row may have been written)'));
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
