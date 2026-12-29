/**
 * What the pairs of `values.ts` do otherwise than in the published version: the pair, what it does now, and why. A pair that
 * differs and is not here fails, and so does one that is here and does not differ. Written by hand: a script would take a fault in.
 */
import type { Dialect } from '../run-values';
import type { PlaceName } from '../values';

const ALL: readonly Dialect[] = ['sqlite', 'postgres', 'mysql'];


export const CHANGED: readonly { readonly on: readonly Dialect[]; readonly cells: Readonly<Record<string, string>>; readonly why: string }[] = [
  {
    on: ALL, why: 'a SQL value (dbNow(), dbRaw(), dbDynamic()) can be written to a text column',
    cells: { 'create text / sql': '"a"', 'createMany text / sql': '"a"', 'update text / sql': '"a"', 'updateMany text / sql': '"a"', 'upsert text / sql': '"a"' },
  },
  {
    on: ALL, why: 'a Date in a condition written as SQL is converted for its column, and a text column refuses it (COND-14, COL-10): it matched no row',
    cells: { 'cond sql tuple / date': 'fails', 'cond sql hole / date': 'fails' },
  },
  {
    on: ['postgres', 'mysql'], why: 'the same of a Date that is none; on SQLite it failed before',
    cells: { 'cond sql tuple / invalidDate': 'fails', 'cond sql hole / invalidDate': 'fails' },
  },
  {
    on: ['mysql'], why: 'a list of integers in a condition on a text column is compared as texts, as on the other databases: the database refused the statement',
    cells: { 'cond update / integers': '[4]', 'cond delete / integers': '[1,2,3]' },
  },
  {
    on: ['mysql'], why: 'a number or a boolean in a condition on a text column is compared as its text, in an update and a delete too, as PostgreSQL does with a number: the database refused the statement',
    cells: { 'cond delete / boolean': '[1,2,3]', 'cond delete / fraction': '[1,2,3,4]', 'cond delete / integer': '[1,2,3]', 'cond delete / number': '[1,2,3]', 'cond delete / over64': '[1,2,3,4]', 'cond update / boolean': '[4]', 'cond update / fraction': '[]', 'cond update / integer': '[4]', 'cond update / number': '[4]', 'cond update / over64': '[]' },
  },
  {
    on: ['mysql'], why: 'a number that is none, or infinite, in a condition on a text column is compared as its text and finds no row, as on the other databases: the database refused the statement',
    cells: { 'cond delete / infinity': '[1,2,3,4]', 'cond delete / nan': '[1,2,3,4]', 'cond list item / infinity': '[2]', 'cond list item / nan': '[2]', 'cond or / infinity': '[2]', 'cond or / nan': '[2]', 'cond sql hole / infinity': '[]', 'cond sql hole / nan': '[]', 'cond sql tuple / infinity': '[]', 'cond sql tuple / nan': '[]', 'cond subquery / infinity': '[]', 'cond subquery / nan': '[]', 'cond text / infinity': '[]', 'cond text / nan': '[]', 'cond tuple item / infinity': '[]', 'cond tuple item / nan': '[]', 'cond update / infinity': '[]', 'cond update / nan': '[]', 'filter of a model / infinity': '[]', 'filter of a model / nan': '[]', 'where of a relation / infinity': '[]', 'where of a relation / nan': '[]' },
  },
  {
    on: ['mysql'], why: 'a Date that is none fails in a batch, as on the other databases: NULL was written',
    cells: { 'createMany datetime / invalidDate': 'fails', 'updateMany datetime / invalidDate': 'fails' },
  },
  {
    on: ['mysql'], why: 'a symbol other than SKIP is no value and fails in a list: its description was written, or it matched no row',
    cells: { 'createMany text / symbol': 'fails', 'updateMany text / symbol': 'fails', 'updateMany key / symbol': 'fails', 'key of findById / symbol': 'fails', 'key of findById / function': 'fails' },
  },
  {
    on: ['postgres'], why: 'a list is no key: its items were taken for more keys',
    cells: { 'key of findById / integers': 'fails' },
  },
  {
    on: ['sqlite'], why: 'bytes are written as bytes into a column of numbers or times too: the text of an object was written; the types refuse them',
    cells: { 'create integer / bytes': '{"type":"Buffer","data":[1,2]}', 'create float / bytes': '{"type":"Buffer","data":[1,2]}', 'create datetime / bytes': '{"type":"Buffer","data":[1,2]}', 'createMany integer / bytes': '{"type":"Buffer","data":[1,2]}', 'createMany float / bytes': '{"type":"Buffer","data":[1,2]}', 'createMany datetime / bytes': '{"type":"Buffer","data":[1,2]}', 'update float / bytes': '{"type":"Buffer","data":[1,2]}', 'update datetime / bytes': '{"type":"Buffer","data":[1,2]}', 'updateMany float / bytes': '{"type":"Buffer","data":[1,2]}', 'updateMany datetime / bytes': '{"type":"Buffer","data":[1,2]}' },
  },
  {
    on: ['sqlite'], why: 'a list or an object is no key: it matched no row, or on MySQL its items were taken for more keys',
    cells: {
      'key of findById / emptyList': 'fails',
      'key of findById / list': 'fails',
      'key of findById / listOfNull': 'fails',
      'key of findById / listOfUndefined': 'fails',
      'key of findById / object': 'fails',
      'key of findById / objects': 'fails',
    },
  },
  {
    on: ['mysql'], why: 'a list or an object is no key: it matched no row, or on MySQL its items were taken for more keys',
    cells: {
      'key of findById / list': 'fails',
      'key of findById / integers': 'fails',
      'key of findById / listOfNull': 'fails',
      'key of findById / listOfUndefined': 'fails',
      'key of findById / object': 'fails',
      'key of findById / objects': 'fails',
    },
  },
  {
    on: ['sqlite'], why: 'bytes are written as bytes: the text of an object was written',
    cells: {
      'create bytes / bytes': '"x0102"',
      'createMany bytes / bytes': '"x0102"',
      'update bytes / bytes': '"x0102"',
      'updateMany bytes / bytes': '"x0102"',
      'create json / bytes': '{"type":"Buffer","data":[1,2]}',
      'createMany json / bytes': '{"type":"Buffer","data":[1,2]}',
      'update json / bytes': '{"type":"Buffer","data":[1,2]}',
      'updateMany json / bytes': '{"type":"Buffer","data":[1,2]}',
    },
  },
  {
    on: ['postgres'], why: 'a batch writes a column of bytes, or a list of objects to one of JSON, whose type the model does not say: the database refused it',
    cells: {
      'createMany bytes / text': '"x61"',
      'createMany bytes / emptyText': '"x"',
      'createMany bytes / null': 'null',
      'createMany bytes / bytes': '"x0102"',
      'createMany bytes / symbol': '"x53796d626f6c287829"',
      'updateMany bytes / text': '"x61"',
      'updateMany bytes / emptyText': '"x"',
      'updateMany bytes / null': 'null',
      'updateMany bytes / undefined': 'null',
      'updateMany bytes / skip': 'null',
      'updateMany bytes / bytes': '"x0102"',
      'updateMany bytes / sql': '"x61"',
      'updateMany bytes / symbol': '"x53796d626f6c287829"',
      'createMany json / emptyList': '[]',
      'createMany json / objects': '[{"a":1},{"a":2}]',
    },
  },
  {
    on: ['postgres'], why: 'a value that is none fails before it is written: the text of an object, or of NaN, was',
    cells: {
      'createMany bytes / invalidDate': 'fails',
      'updateMany bytes / invalidDate': 'fails',
      'updateMany json / bytes': 'fails',
      'updateMany json / sql': 'fails',
    },
  },
  {
    on: ['mysql'], why: 'a batch writes a column of JSON whose type the model does not say, and a list to one of bytes as its JSON text: the database refused it',
    cells: {
      'createMany bytes / emptyList': '"x5b5d"',
      'createMany bytes / list': '"x5b2261222c202262225d"',
      'createMany bytes / integers': '"x5b312c20325d"',
      'createMany bytes / listOfNull': '"x5b2261222c206e756c6c5d"',
      'createMany bytes / listOfUndefined': '"x5b2261222c206e756c6c5d"',
      'createMany bytes / objects': '"x5b7b2261223a20317d2c207b2261223a20327d5d"',
      'updateMany bytes / emptyList': '"x5b5d"',
      'updateMany bytes / list': '"x5b2261222c202262225d"',
      'updateMany bytes / integers': '"x5b312c20325d"',
      'updateMany bytes / listOfNull': '"x5b2261222c206e756c6c5d"',
      'updateMany bytes / listOfUndefined': '"x5b2261222c206e756c6c5d"',
      'updateMany bytes / objects': '"x5b7b2261223a20317d2c207b2261223a20327d5d"',
      'createMany json / integer': '1',
      'createMany json / number': '1',
      'createMany json / fraction': '1.5',
      'createMany json / over64': '18446744073709552000',
      'createMany json / boolean': '1',
      'createMany json / null': 'null',
      'createMany json / undefined': 'null',
      'createMany json / skip': 'null',
      'createMany json / emptyList': '[]',
      'createMany json / list': '["a","b"]',
      'createMany json / integers': '[1,2]',
      'createMany json / listOfNull': '["a",null]',
      'createMany json / listOfUndefined': '["a",null]',
      'createMany json / object': '{"a":1}',
      'createMany json / objects': '[{"a":1},{"a":2}]',
      'updateMany json / integer': '1',
      'updateMany json / number': '1',
      'updateMany json / fraction': '1.5',
      'updateMany json / over64': '18446744073709552000',
      'updateMany json / boolean': '1',
      'updateMany json / null': 'null',
      'updateMany json / undefined': 'null',
      'updateMany json / skip': 'null',
      'updateMany json / emptyList': '[]',
      'updateMany json / list': '["a","b"]',
      'updateMany json / integers': '[1,2]',
      'updateMany json / listOfNull': '["a",null]',
      'updateMany json / listOfUndefined': '["a",null]',
      'updateMany json / object': '{"a":1}',
      'updateMany json / objects': '[{"a":1},{"a":2}]',
    },
  },
  {
    on: ['mysql'], why: 'a time that is none and a symbol fail in a batch: NULL or the description was written',
    cells: {
      'create bytes / invalidDate': 'fails',
      'createMany bytes / invalidDate': 'fails',
      'createMany bytes / symbol': 'fails',
      'updateMany bytes / invalidDate': 'fails',
      'updateMany bytes / symbol': 'fails',
    },
  },
  {
    on: ['mysql'], why: 'an object is written as its JSON text: [object Object] was',
    cells: {
      'createMany bytes / object': '"x7b2261223a20317d"',
      'updateMany bytes / object': '"x7b2261223a20317d"',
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
    on: ['mysql'], why: 'one row writes a list or an object to a column of bytes or of JSON whose type the model does not say as its JSON text: an update, and a create with a middleware, failed or wrote [object Object]',
    cells: {
      'create bytes / emptyList': '"x5b5d"',
      'create bytes / list': '"x5b2261222c202262225d"',
      'create bytes / integers': '"x5b312c20325d"',
      'create bytes / listOfNull': '"x5b2261222c206e756c6c5d"',
      'create bytes / listOfUndefined': '"x5b2261222c206e756c6c5d"',
      'create bytes / object': '"x7b2261223a20317d"',
      'create bytes / objects': '"x5b7b2261223a20317d2c207b2261223a20327d5d"',
      'update bytes / emptyList': '"x5b5d"',
      'update bytes / list': '"x5b2261222c202262225d"',
      'update bytes / integers': '"x5b312c20325d"',
      'update bytes / listOfNull': '"x5b2261222c206e756c6c5d"',
      'update bytes / listOfUndefined': '"x5b2261222c206e756c6c5d"',
      'update bytes / object': '"x7b2261223a20317d"',
      'update bytes / objects': '"x5b7b2261223a20317d2c207b2261223a20327d5d"',
      'create json / emptyList': '[]',
      'create json / list': '["a","b"]',
      'create json / integers': '[1,2]',
      'create json / listOfNull': '["a",null]',
      'create json / listOfUndefined': '["a",null]',
      'create json / object': '{"a":1}',
      'create json / objects': '[{"a":1},{"a":2}]',
      'update json / emptyList': '[]',
      'update json / list': '["a","b"]',
      'update json / integers': '[1,2]',
      'update json / listOfNull': '["a",null]',
      'update json / listOfUndefined': '["a",null]',
      'update json / object': '{"a":1}',
      'update json / objects': '[{"a":1},{"a":2}]',
    },
  },
  {
    on: ['postgres', 'mysql'], why: 'a function is no value and fails before the statement is sent, as on SQLite: it matched no row. In the other places the types refuse it',
    cells: { 'filter of a model / function': 'fails', 'where of a relation / function': 'fails' },
  },
];

/** The places the published version does not have: it fails there with every kind, and there is nothing to compare. */
export const NEW: Readonly<Partial<Record<PlaceName, string>>> = {
  'cond eq': 'the conditions of the methods of a column are taken as an object', 'cond in': 'the conditions of the methods of a column are taken as an object',
  'param of dbDynamic': 'a SQL value can be written to a text column',
};
