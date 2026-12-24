/**
 * What generated code reads its rows with: one function per declared type of a column, and the two that
 * take a single row. A value that already has the declared form is returned by the first test; any other is
 * converted when it is the same value in another form, and fails when it is not.
 *
 * A reader takes the value, and what a failure says of it: the declared row and the field.
 */

import { ExprFailure } from 'behavior-contracts/runtime';
import { I64_MIN, I64_MAX } from './coltype';
import { RowCountError } from './errors';
import type { RowRecord } from './runtime';

/** The largest integer below which every one has a float of its own. */
const MAX_EXACT = 2n ** 53n;

/** The value's type as a failure names it. */
function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'bigint') return 'int';
  if (typeof value === 'number') return 'float';
  if (Array.isArray(value)) return 'arr';
  return typeof value === 'object' ? 'obj' : typeof value;
}

const rawText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'bigint' ? String(value) : JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? String(v) : v));

/** The failure of a value that is not of its declared type, or that the row does not have. */
function mismatch(value: unknown, model: string, field: string, expectedType: string, where = ''): ExprFailure {
  const at = `node '${model}': ${field}`;
  if (value === undefined) return new ExprFailure('MISSING_PROP', `${at}: required field is absent`, { kind: 'missingField', model, field, expectedType });
  const actualWireType = typeName(value);
  return new ExprFailure('TYPE_MISMATCH', `${at}: expected ${expectedType}${where}, got ${actualWireType}`, { kind: 'typeMismatch', model, field, expectedType, actualWireType, rawValue: rawText(value) });
}

function toInt(value: unknown, model: string, field: string, expected: string): bigint {
  if (typeof value === 'number' && Number.isInteger(value) && value >= -(2 ** 63) && value < 2 ** 63) return BigInt(value);
  throw mismatch(value, model, field, expected, typeof value === 'bigint' ? ' within i64 (got a magnitude beyond int64)' : '');
}

function toFloat(value: unknown, model: string, field: string, expected: string): number {
  if (typeof value !== 'bigint') throw mismatch(value, model, field, expected);
  if (value > MAX_EXACT || value < -MAX_EXACT) throw new ExprFailure('PRECISION_LOSS', `int ${value} exceeds exact float range (±2^53)`);
  return Number(value);
}

function toBoolean(value: unknown, model: string, field: string, expected: string): boolean {
  if (typeof value === 'bigint') return value !== 0n;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'boolean') return value;
  throw mismatch(value, model, field, expected);
}

function toNumericText(value: unknown, model: string, field: string, expected: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  throw mismatch(value, model, field, expected);
}

const isAbsent = (value: unknown): value is null | undefined => value === null || value === undefined;
const inI64 = (value: unknown): value is bigint => typeof value === 'bigint' && value >= I64_MIN && value <= I64_MAX;

// @implements FR-204
export function stringField(value: unknown, model: string, field: string): string {
  if (typeof value === 'string') return value;
  throw mismatch(value, model, field, 'string');
}

export function optString(value: unknown, model: string, field: string): string | null {
  if (typeof value === 'string') return value;
  if (isAbsent(value)) return null;
  throw mismatch(value, model, field, 'opt(string)');
}

/** An integer whose column cannot hold more than 64 bits signed (PostgreSQL, SQLite). */
export function intField(value: unknown, model: string, field: string): bigint {
  return typeof value === 'bigint' ? value : toInt(value, model, field, 'int');
}

export function optInt(value: unknown, model: string, field: string): bigint | null {
  if (typeof value === 'bigint') return value;
  return isAbsent(value) ? null : toInt(value, model, field, 'opt(int)');
}

/** An integer of MySQL, whose BIGINT UNSIGNED reaches past bc's `int`: a value outside it fails. */
export function int64Field(value: unknown, model: string, field: string): bigint {
  return inI64(value) ? value : toInt(value, model, field, 'int');
}

export function optInt64(value: unknown, model: string, field: string): bigint | null {
  if (inI64(value)) return value;
  return isAbsent(value) ? null : toInt(value, model, field, 'opt(int)');
}

export function floatField(value: unknown, model: string, field: string): number {
  return typeof value === 'number' ? value : toFloat(value, model, field, 'float');
}

export function optFloat(value: unknown, model: string, field: string): number | null {
  if (typeof value === 'number') return value;
  return isAbsent(value) ? null : toFloat(value, model, field, 'opt(float)');
}

/** A boolean of PostgreSQL. */
export function boolField(value: unknown, model: string, field: string): boolean {
  if (typeof value === 'boolean') return value;
  throw mismatch(value, model, field, 'bool');
}

export function optBool(value: unknown, model: string, field: string): boolean | null {
  if (typeof value === 'boolean') return value;
  if (isAbsent(value)) return null;
  throw mismatch(value, model, field, 'opt(bool)');
}

/** A boolean of MySQL / SQLite, which store it as an integer: every value but 0 is true. */
export const intBoolField = (value: unknown, model: string, field: string): boolean => toBoolean(value, model, field, 'bool');
export const optIntBool = (value: unknown, model: string, field: string): boolean | null => (isAbsent(value) ? null : toBoolean(value, model, field, 'opt(bool)'));

/**
 * A DECIMAL / NUMERIC / JSON column of SQLite, which stores a numeric text as a number: the number as
 * JavaScript writes it (`12.50` reads as `12.5`, `28.00` as `28`).
 */
export const numericTextField = (value: unknown, model: string, field: string): string => toNumericText(value, model, field, 'string');
export const optNumericText = (value: unknown, model: string, field: string): string | null => (isAbsent(value) ? null : toNumericText(value, model, field, 'opt(string)'));

/** An array column (PostgreSQL), whose elements the generated code reads one by one. */
export function listField(value: unknown, model: string, field: string): readonly unknown[] {
  if (Array.isArray(value)) return value;
  throw mismatch(value, model, field, 'arr');
}

export function optList(value: unknown, model: string, field: string): readonly unknown[] | null {
  if (Array.isArray(value)) return value;
  if (isAbsent(value)) return null;
  throw mismatch(value, model, field, 'opt(arr)');
}

/** The row of a statement that gives none or one. */
// @implements FR-101, FR-104
export function atMostOneRow(rows: readonly RowRecord[]): RowRecord | null {
  if (rows.length > 1) throw new RowCountError('expected at most 1 row, got more');
  return rows.length === 0 ? null : rows[0];
}

/** The row of a statement that always gives one. */
// @implements FR-102, FR-104
export function exactlyOneRow(rows: readonly RowRecord[]): RowRecord {
  if (rows.length > 1) throw new RowCountError('expected 1 row, got more');
  if (rows.length === 0) throw new RowCountError('expected 1 row, got none (the row may have been written)');
  return rows[0];
}
