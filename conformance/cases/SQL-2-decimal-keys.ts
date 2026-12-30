import type { ExecCase } from '../harness';

const RATES_STATE = 'SELECT name FROM conf_rates ORDER BY name';
const read = { verifies: ['SQL-2', 'REL-1-01'] };
const written = { writes: true, dbState: [RATES_STATE], verifies: ['SQL-2'] };

/** A DECIMAL key with a fraction finds its rows, in a relation, in a write that gives its keys, and after a SKIP. */
// @implements GEN-2
export const exec: readonly ExecCase[] = [
  { id: 'ratesWithUses: relations keyed by a DECIMAL with a fraction, one key, two and limited', entry: 'ratesWithUses', input: {}, ...read },
  { id: 'ratesOfKeys: a DECIMAL list left out gives no rows', entry: 'ratesOfKeys', input: {}, ...read },
  { id: 'addRates: createMany() of DECIMAL keys, returning them', entry: 'addRates', input: { rows: [{ k: '4.5', g: 4n, name: 'd' }, { k: '5.5', g: 5n, name: 'e' }] }, ...written },
  { id: 'addRatesOnce: createMany() ignoring a duplicate DECIMAL key, returning the others', entry: 'addRatesOnce', input: { rows: [{ k: '1.5', g: 1n, name: 'x' }, { k: '6.5', g: 6n, name: 'f' }] }, ...written },
  { id: 'renameRates: update() of a list of DECIMAL keys and a condition that may be left out', entry: 'renameRates', input: { keys: ['1.5', '2.5'], to: 'r' }, ...written },
  { id: 'renameRates: update() with the condition that may be left out', entry: 'renameRates', input: { keys: ['1.5', '2.5'], g: 1n, to: 's' }, ...written },
  { id: 'removeRates: delete() of a list of DECIMAL keys and a condition that may be left out', entry: 'removeRates', input: { keys: ['1.5', '3.5'], g: 2n }, ...written },
];
