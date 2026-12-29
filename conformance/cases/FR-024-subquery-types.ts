import type { ExecCase } from '../harness';

const LOTS_STATE = 'SELECT id, code, due, at, flag FROM conf_lots ORDER BY id';
const read = { verifies: ['COND-5-01', 'SQL-2'] };
const queried = { verifies: ['FR-024-01', 'FR-035-01', 'QM-1', 'SQL-2'] };
const written = { writes: true, dbState: ['SELECT id, lot_id FROM conf_lot_notes ORDER BY id'], verifies: ['COND-14', 'SQL-2'] };
const either = { verifies: ['COND-3', 'SQL-2'] };
const lots = { writes: true, dbState: [LOTS_STATE], verifies: ['COND-5-01', 'SQL-2'] };

/** A list for a column of a subquery is of the type that column has, not of one of the same name in the model outside. */
// @implements GEN-2
export const exec: readonly ExecCase[] = [
  { id: 'lotsOfCodes: inSubquery(), texts where the model outside has a number', entry: 'lotsOfCodes', input: { codes: ['paid', '007'] }, ...read },
  { id: 'lotsNotOfDays: notInSubquery(), days where the model outside has a number', entry: 'lotsNotOfDays', input: { days: ['2026-06-01', '2026-07-01'] }, ...read },
  { id: 'lotsOfTimes: exists(), times where the model outside has a number', entry: 'lotsOfTimes', input: { times: ['2026-06-02 03:00:00', '2026-07-01 03:00:00'] }, ...read },
  { id: 'lotsNotOfFlags: notExists(), booleans where the model outside has a number', entry: 'lotsNotOfFlags', input: { flags: [true] }, ...read },
  { id: 'lotsOfAny: a list of texts that may be left out', entry: 'lotsOfAny', input: { codes: ['paid', '007'] }, ...read },
  { id: 'lotsOfAny: a list of days and one of times that may be left out', entry: 'lotsOfAny', input: { days: ['2026-06-02', '2026-07-01'], times: ['2026-06-02 03:00:00'] }, ...read },
  { id: 'lotsJoinedByCodes: a column of a joined table, written with its table', entry: 'lotsJoinedByCodes', input: { codes: ['paid', '007'] }, ...read },
  { id: 'lotsJoinedByTimes: times given as Date for a column of a joined table', entry: 'lotsJoinedByTimes', input: { at: '2027-01-10T12:00:00.000Z', times: ['2027-01-10T12:00:00.000Z', '2027-01-10T13:30:00.000Z'] }, ...written },
  { id: 'lotsJoinedNotByTimes: NOT IN (?) of times given as Date for a column of a joined table', entry: 'lotsJoinedNotByTimes', input: { at: '2027-01-10T12:00:00.000Z', times: ['2027-01-10T12:00:00.000Z', '2027-01-10T13:30:00.000Z'] }, ...written },
  { id: 'lotsJoinedButOf: NOT IN (?) of a list of texts that may be left out', entry: 'lotsJoinedButOf', input: { codes: ['paid', '007'] }, ...read },
  { id: 'lotsJoinedButOf: NOT IN (?) of a list of times that may be left out', entry: 'lotsJoinedButOf', input: { times: ['2027-01-10T12:00:00.000Z'] }, ...read },
  { id: 'lotsJoinedButOf: every list of NOT IN (?) is left out', entry: 'lotsJoinedButOf', input: {}, ...read },
  { id: 'lotsJoinedButOf: NOT IN (?) of an empty list', entry: 'lotsJoinedButOf', input: { codes: [] }, ...read },
  { id: 'lotNotesEither: a list of texts in an or()', entry: 'lotNotesEither', input: { codes: ['paid', '007'], times: [], id: 0n }, ...either },
  { id: 'lotNotesEither: a list of times in an or()', entry: 'lotNotesEither', input: { codes: [], times: ['2026-06-02 03:00:00', '2026-07-01 03:00:00'], id: 0n }, ...either },
  { id: 'lotNotesEither: no value in the lists of an or()', entry: 'lotNotesEither', input: { codes: ['007'], times: [], id: 2n }, ...either },
  { id: 'lotNotesEitherNot: NOT IN (?) of a list of texts in an or()', entry: 'lotNotesEitherNot', input: { codes: ['paid', '007'], id: 0n }, ...either },
  { id: 'lotNotesEitherNot: NOT IN (?) of an empty list in an or()', entry: 'lotNotesEitherNot', input: { codes: [], id: 1n }, ...either },
  { id: 'removeLotNotesEither: DELETE of the rows of a list of texts in an or()', entry: 'removeLotNotesEither', input: { codes: ['paid', '007'], id: 0n }, ...written, verifies: either.verifies },
  { id: 'lotsKeyedByCode: a composite key of a column of the model that is read and one of a joined table', entry: 'lotsKeyedByCode', input: { first: 1n, second: 2n, code: 'paid' }, ...read },
  { id: 'lotsKeyedByDay: a composite key of columns of a joined table', entry: 'lotsKeyedByDay', input: { first: 1n, second: 2n, day: '2026-06-02' }, ...read },
  { id: 'firstTwoKeyed: a composite key of a model of a query', entry: 'firstTwoKeyed', input: { first: 10n, second: 11n, title: 'a2' }, ...queried },
  { id: 'reportKeyed: a composite key of a model of a query with arguments', entry: 'reportKeyed', input: { since: '2026-01-01', until: '2027-01-01', first: 1n, second: 2n, author: 'Bob' }, ...queried },
  { id: 'recodeLots: UPDATE of the rows of a subquery with a list of texts', entry: 'recodeLots', input: { codes: ['paid', '007'], to: 9 }, ...lots },
  { id: 'removeLotsNotOfDays: DELETE of the rows of notInSubquery() with a list of days', entry: 'removeLotsNotOfDays', input: { days: ['2026-06-01', '2026-06-02'] }, ...lots },
  { id: 'removeLotsOfTimes: DELETE of the rows of exists() with a list of times', entry: 'removeLotsOfTimes', input: { times: ['2026-06-01 03:00:00', '2026-07-01 03:00:00'] }, ...lots },
];
