import type { ExecCase } from '../harness';

const SUMS_STATE = 'SELECT name FROM conf_sums ORDER BY name';
const read = { verifies: ['SQL-2'] };
const written = { writes: true, dbState: [SUMS_STATE], verifies: ['SQL-2'] };
const big = (digit: string): string => `${digit}${'0'.repeat(39)}`;

/** A list of the keys of a DECIMAL column finds every row it names, keys of 40 digits too. */
// @implements GEN-2
export const exec: readonly ExecCase[] = [
  { id: 'sumsOf: a list of 40-digit keys', entry: 'sumsOf', input: { ids: [big('1'), `-${big('1')}`] }, ...read },
  { id: 'sumsNotOf: NOT IN (?) of 40-digit keys', entry: 'sumsNotOf', input: { ids: [big('1'), `-${big('1')}`] }, ...read },
  { id: 'renameSums: updateMany() of 40-digit keys', entry: 'renameSums', input: { rows: [{ id: big('1'), name: 'x' }, { id: big('2'), name: 'y' }] }, ...written },
  { id: 'removeSums: delete() of a list of 40-digit keys', entry: 'removeSums', input: { ids: [big('2'), `-${big('1')}`] }, ...written },
];
