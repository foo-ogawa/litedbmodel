/**
 * What the pairs of `values.ts` do otherwise than in the published version: the pair, what it does now, and why. A pair that
 * differs and is not here fails, and so does one that is here and does not differ. Written by hand: a script would take a fault in.
 */
import type { Dialect } from '../run-values';
import type { PlaceName } from '../values';

const ALL: readonly Dialect[] = ['sqlite', 'postgres', 'mysql'];

export const CHANGED: readonly { readonly on: readonly Dialect[]; readonly cells: Readonly<Record<string, string>>; readonly why: string }[] = [
  {
    on: ['postgres'], why: 'a batch writes a column of bytes, or a list of objects to one of JSON, whose type the model does not say: the database refused it',
    cells: {
      'createMany bytes / emptyText': '"x"',
      'updateMany bytes / emptyText': '"x"',
      'updateMany bytes / sql': '"x61"',
    },
  },
  {
    on: ['postgres'], why: 'a value that is none fails before it is written: the text of an object, or of NaN, was',
    cells: {
      'updateMany json / sql': 'fails',
    },
  },
  {
    on: ALL, why: 'a SQL value among the values of a list, of a tuple or of a condition written as SQL is part of the statement: the call failed, or the value was compared as a text',
    cells: { 'cond list item / sql': '[1,2]', 'cond tuple item / sql': '[1]', 'cond sql tuple / sql': '[1]', 'cond sql hole / sql': '[1]' },
  },
  {
    on: ['sqlite'], why: 'a SQL value is no key of updateMany: the row was not updated, without a word',
    cells: { 'updateMany key / sql': 'fails' },
  },
  {
    on: ['sqlite'], why: 'the database has no NaN in a column of floating-point numbers, and the column takes none (COL-3): NULL was written, or no row found',
    cells: { 'cond float / nan': 'fails', 'create float / nan': 'fails', 'createMany float / nan': 'fails', 'update float / nan': 'fails', 'updateMany float / nan': 'fails' },
  },
];

/** The places the published version does not have: it fails there with every kind, and there is nothing to compare. */
export const NEW: Readonly<Partial<Record<PlaceName, string>>> = {
  'cond eq': 'the conditions of the methods of a column are taken as an object', 'cond in': 'the conditions of the methods of a column are taken as an object',
  'param of dbDynamic': 'a SQL value can be written to a text column',
};
