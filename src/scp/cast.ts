/**
 * The columns the database has no value of the declared type for ({@link _CastColumns}): read as that type, in place.
 */
import { undeclaredInteger } from '../drivers/sqlite';
import type { _CastColumns } from './leaf-transport';

/** Read `cast`'s columns of `rows` as their declared type. */
// @implements COL-2, COL-8
export function castColumns(rows: Record<string, unknown>[], cast: _CastColumns): void {
  for (const column of cast.bool ?? []) {
    for (const row of rows) {
      const v = row[column];
      if (v === 0n || v === 0) row[column] = false;
      else if (v === 1n || v === 1) row[column] = true;
    }
  }
  for (const column of cast.text ?? []) {
    for (const row of rows) {
      const v = row[column];
      if (typeof v === 'number' || typeof v === 'bigint') row[column] = decimalText(v);
    }
  }
  for (const column of cast.passthrough ?? []) {
    for (const row of rows) {
      const v = row[column];
      if (typeof v === 'bigint') row[column] = undeclaredInteger(v);
    }
  }
}

/** The shortest decimal text of a number, without an exponent. */
// @implements COL-2, COL-2-1
function decimalText(v: number | bigint): string {
  const text = String(v);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (m === null) return text;
  const digits = m[2] + (m[3] ?? '');
  const point = 1 + Number(m[4]); // where the decimal point goes in `digits`
  if (point <= 0) return `${m[1]}0.${'0'.repeat(-point)}${digits}`;
  return m[1] + (digits.length <= point ? digits.padEnd(point, '0') : `${digits.slice(0, point)}.${digits.slice(point)}`);
}
