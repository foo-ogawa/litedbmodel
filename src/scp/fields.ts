/**
 * What generated code reads its rows with: one function per declared type of a column, and the two that
 * take a single row. A value that already has the declared form is returned by the first test; every other
 * one goes to behavior-contracts, which converts it or fails with the text and the detail of its own check.
 */

import { ExprFailure, conformMissingProp, conformScalar, conformShapeFail, type ExprFailureCode, type Value } from 'behavior-contracts/runtime';
import { I64_MIN, I64_MAX } from './coltype';

/** The step of the generated code a value belongs to: its node, and the place of its result. */
export interface Step {
  readonly node: string;
  readonly path: string;
}

type Rows = readonly object[];
type Scalar = 'string' | 'int' | 'float' | 'bool';

/** Where `row` is, spelled only when a failure reports it. `rows` is absent when the step gives one row. */
function placeOf(step: Step, rows?: Rows, row?: object): string {
  return rows === undefined ? step.path : `${step.path}[${rows.indexOf(row!)}]`;
}

/** Convert a value that does not have the form of `type` yet, or fail. */
function convert(step: Step, type: Scalar, value: unknown, name: string, rows?: Rows, row?: object): Value {
  const place = placeOf(step, rows, row);
  if (value === undefined) conformMissingProp(step.node, place, name, type);
  return conformScalar(step.node, value as Value, type, place, name) as Value;
}

// @implements FR-204
export function stringField(step: Step, value: unknown, name: string, rows?: Rows, row?: object): string {
  return typeof value === 'string' ? value : (convert(step, 'string', value, name, rows, row) as string);
}

export function optString(step: Step, value: unknown, name: string, rows?: Rows, row?: object): string | null {
  return value === null || value === undefined ? null : stringField(step, value, name, rows, row);
}

/** An integer whose column cannot hold more than 64 bits signed (PostgreSQL, SQLite). */
export function intField(step: Step, value: unknown, name: string, rows?: Rows, row?: object): bigint {
  return typeof value === 'bigint' ? value : (convert(step, 'int', value, name, rows, row) as bigint);
}

export function optInt(step: Step, value: unknown, name: string, rows?: Rows, row?: object): bigint | null {
  return value === null || value === undefined ? null : intField(step, value, name, rows, row);
}

/** An integer of MySQL, whose BIGINT UNSIGNED reaches past bc's `int`: a value outside it fails. */
export function int64Field(step: Step, value: unknown, name: string, rows?: Rows, row?: object): bigint {
  return typeof value === 'bigint' && value >= I64_MIN && value <= I64_MAX ? value : (convert(step, 'int', value, name, rows, row) as bigint);
}

export function optInt64(step: Step, value: unknown, name: string, rows?: Rows, row?: object): bigint | null {
  return value === null || value === undefined ? null : int64Field(step, value, name, rows, row);
}

export function floatField(step: Step, value: unknown, name: string, rows?: Rows, row?: object): number {
  return typeof value === 'number' ? value : (convert(step, 'float', value, name, rows, row) as number);
}

export function optFloat(step: Step, value: unknown, name: string, rows?: Rows, row?: object): number | null {
  return value === null || value === undefined ? null : floatField(step, value, name, rows, row);
}

/** A boolean of PostgreSQL. */
export function boolField(step: Step, value: unknown, name: string, rows?: Rows, row?: object): boolean {
  return typeof value === 'boolean' ? value : (convert(step, 'bool', value, name, rows, row) as boolean);
}

export function optBool(step: Step, value: unknown, name: string, rows?: Rows, row?: object): boolean | null {
  return value === null || value === undefined ? null : boolField(step, value, name, rows, row);
}

/** A boolean of MySQL / SQLite, which store it as an integer: every value but 0 is true. */
export function intBoolField(step: Step, value: unknown, name: string, rows?: Rows, row?: object): boolean {
  if (typeof value === 'bigint') return value !== 0n;
  return typeof value === 'number' ? value !== 0 : boolField(step, value, name, rows, row);
}

export function optIntBool(step: Step, value: unknown, name: string, rows?: Rows, row?: object): boolean | null {
  return value === null || value === undefined ? null : intBoolField(step, value, name, rows, row);
}

/**
 * A DECIMAL / NUMERIC / JSON column of SQLite, which stores a numeric text as a number: the number as
 * JavaScript writes it (`12.50` reads as `12.5`, `28.00` as `28`).
 */
export function numericTextField(step: Step, value: unknown, name: string, rows?: Rows, row?: object): string {
  return typeof value === 'number' || typeof value === 'bigint' ? String(value) : stringField(step, value, name, rows, row);
}

export function optNumericText(step: Step, value: unknown, name: string, rows?: Rows, row?: object): string | null {
  return value === null || value === undefined ? null : numericTextField(step, value, name, rows, row);
}

/** The JS type of a value that already has the form of each element type. */
const JS_TYPE = { string: 'string', int: 'bigint', float: 'number', bool: 'boolean' } as const;
type ElementOf = { string: string; int: bigint; float: number; bool: boolean };

/** An array column (PostgreSQL). */
function listField<T extends Scalar>(step: Step, element: T, value: unknown, name: string, rows?: Rows, row?: object): ElementOf[T][] {
  if (value === undefined) conformMissingProp(step.node, placeOf(step, rows, row), name, { arr: element });
  if (!Array.isArray(value)) conformShapeFail(step.node, `${placeOf(step, rows, row)}.${name}`, { arr: element }, value as Value);
  return (value as unknown[]).map((e, i) =>
    (typeof e === JS_TYPE[element] ? e : conformScalar(step.node, e as Value, element, `${placeOf(step, rows, row)}.${name}`, i)) as ElementOf[T]);
}

function optList<T extends Scalar>(step: Step, element: T, value: unknown, name: string, rows?: Rows, row?: object): ElementOf[T][] | null {
  return value === null || value === undefined ? null : listField(step, element, value, name, rows, row);
}

// One name per element type, so that a declaration can name the function of a column.
export const stringListField = (step: Step, value: unknown, name: string, rows?: Rows, row?: object): string[] => listField(step, 'string', value, name, rows, row);
export const optStringList = (step: Step, value: unknown, name: string, rows?: Rows, row?: object): string[] | null => optList(step, 'string', value, name, rows, row);
export const intListField = (step: Step, value: unknown, name: string, rows?: Rows, row?: object): bigint[] => listField(step, 'int', value, name, rows, row);
export const optIntList = (step: Step, value: unknown, name: string, rows?: Rows, row?: object): bigint[] | null => optList(step, 'int', value, name, rows, row);
export const floatListField = (step: Step, value: unknown, name: string, rows?: Rows, row?: object): number[] => listField(step, 'float', value, name, rows, row);
export const optFloatList = (step: Step, value: unknown, name: string, rows?: Rows, row?: object): number[] | null => optList(step, 'float', value, name, rows, row);
export const boolListField = (step: Step, value: unknown, name: string, rows?: Rows, row?: object): boolean[] => listField(step, 'bool', value, name, rows, row);
export const optBoolList = (step: Step, value: unknown, name: string, rows?: Rows, row?: object): boolean[] | null => optList(step, 'bool', value, name, rows, row);

/** The row of a statement that gives none or one. */
// @implements FR-101, FR-104
export function atMostOneRow<R>(step: Step, rows: readonly R[]): R | null {
  if (rows.length > 1) throw rowCountFailure(step, 'expected at most 1 row, got more');
  return rows.length === 0 ? null : rows[0];
}

/** The row of a statement that always gives one. */
// @implements FR-102, FR-104
export function exactlyOneRow<R>(step: Step, rows: readonly R[]): R {
  if (rows.length > 1) throw rowCountFailure(step, 'expected 1 row, got more');
  if (rows.length === 0) throw rowCountFailure(step, 'expected 1 row, got none (the row may have been written)');
  return rows[0];
}

/** The same class as a type mismatch, under the code of a failed step. */
function rowCountFailure(step: Step, problem: string): ExprFailure {
  // behavior-contracts lists `OP_FAILED` among the codes of a failed plan step, not among these
  const code = 'OP_FAILED' as unknown as ExprFailureCode;
  return new ExprFailure(code, `node '${step.node}': ${step.path}: ${problem}`);
}
