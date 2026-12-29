/** The rows of a statement, for a test that calls the leaves itself: what the generated code gives a leaf, and does with the rows. */

import { attach, type ReadRows, type ResultFields } from '../../src/scp/leaves';
import { distinctKeys } from '../../src/scp/grouping';

type Row = Record<string, unknown>;

/** The last arguments of a leaf that gives rows: each one is a new object, with the columns as they come. */
export const AS_GIVEN: readonly [ResultFields, ReadRows<Row>] = [{ model: 'Row', columns: [] }, (rows) => rows.map((row) => ({ ...(row as Row) }))];

/** The keys of a relation. */
export const keysOf = (rows: readonly Row[], column: string): unknown[] => distinctKeys(rows.map((r) => r[column]));

/** Each parent with the children of its key in `into`. */
export const nested = (parents: Row[], children: Row[], pk: string, fk: string, into: string, single = false): Row[] =>
  attach(parents, parents.map((r) => r[pk] ?? null), children, children.map((r) => r[fk] ?? null), `x:${into}`, single);
