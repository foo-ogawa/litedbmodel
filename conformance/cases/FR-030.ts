import type { ExecCase, Uses } from '../harness';

/** Of any number of parents and of any keys, the statements of a relation are one: this is in the number of `expectedStatements`. */
// @implements REL-8
const each = (relation: string, entry: string, one: number[], many: number[], gives: 'FR-030-07' | 'FR-030-10', uses: Uses = { [relation]: {} }, also: readonly string[] = []): readonly ExecCase[] => [
  { id: `uses: ${relation} of one row`, entry, input: { ids: one }, uses, verifies: ['FR-001-03', 'FR-004-03', 'FR-030-02', gives, ...also] },
  { id: `uses: ${relation} of the rows read together`, entry, input: { ids: many }, uses, verifies: ['FR-001-02', 'FR-001-03', 'FR-004-01', 'FR-004-03', 'FR-030-02', 'FR-030-05', gives, ...also] },
];

/** The relations of the rows a method gave, read after it as an application reads them, and all of them again. */
// @implements REL-8
export const exec: readonly ExecCase[] = [
  { id: 'uses: none, and no statement is sent for a relation', entry: 'usersIn', input: { ids: [1, 2, 3] }, uses: {}, verifies: ['FR-030-03'] },
  // One column, then two: a hasMany, a belongsTo and a hasOne of each.
  ...each('livePosts', 'usersIn', [1], [1, 2, 3], 'FR-030-07'),
  ...each('author', 'postsIn', [10], [10, 11, 12], 'FR-030-10'),
  ...each('profile', 'membersIn', [1], [1, 2], 'FR-030-10'),
  ...each('items', 'membersIn', [1], [1, 2], 'FR-030-07'),
  ...each('member', 'itemsIn', [1], [1, 2, 3, 4], 'FR-030-10'),
  ...each('item', 'membersIn', [1], [1, 2], 'FR-030-10'),
  // With a limit for each parent, and of a date-time alone and with a text.
  ...each('lastItems', 'membersIn', [1], [1, 2], 'FR-030-07'),
  ...each('bookings', 'slotsIn', [1], [1, 2, 3], 'FR-030-07'),
  ...each('roomBookings', 'slotsIn', [1], [1, 2, 3], 'FR-030-07'),
  // Of models with an order and a group of their own.
  ...['newPosts', 'oldPosts', 'firstPost', 'asAuthor', 'asLastAuthor'].flatMap((name) => each(name, 'writersIn', [1], [1, 2, 3], 'FR-030-07', undefined, ['FR-026-01', 'MODEL-2-02'])),
  ...each('newPost', 'writersIn', [1], [1, 2, 3], 'FR-030-10', undefined, ['FR-026-01', 'MODEL-2-02']),
  { id: 'writersRead: relations of models with an order and a group of their own, read in the method', entry: 'writersRead', input: {}, verifies: ['FR-026-01', 'MODEL-2-02'] },
  // Of a row whose columns are in no order of a language.
  ...each('labels', 'shelvesIn', [10], [10, 12], 'FR-030-07'),
  // Of two models of the same columns, each of a table of its own.
  ...each('pals', 'matesIn', [1], [1, 2], 'FR-030-07'),
  ...['one row', 'the rows read together'].map((of, i): ExecCase => ({ id: `uses: pals of ${of} of another model`, entry: 'oldMatesIn', input: { ids: i === 0 ? [1] : [1, 2, 3] }, uses: { pals: {} }, verifies: ['FR-030-02', 'FR-030-07'] })),
  { id: 'matesRead: the same relation of two models, read in the method', entry: 'matesRead', input: {}, verifies: ['FR-001-02', 'FR-001-03'] },
  // Of bytes, alone and with a number, which may be null.
  ...['tokenUses', 'lastTokenUse', 'partUses', 'lastPartUse'].flatMap((name) => each(name, 'tokensIn', [1], [1, 2, 3, 4], 'FR-030-07')),
  ...each('tokenOf', 'tokenUsesIn', [11], [11, 12, 13, 14, 15], 'FR-030-10'),
  { id: 'tokensRead: relations keyed by bytes, read in the method', entry: 'tokensRead', input: {}, verifies: ['FR-001-02', 'FR-001-03'] },
  // Of keys the database takes for one, though they are not written alike, and of texts that are not one.
  ...[
    ...['paidByAmount', 'paidByAt', 'paidByUid', 'paidByExact', 'paidByAmountAndAt', 'paidByCode', 'paidByWord', 'paidByPartAndWord', 'lastPaidByWord'].flatMap((name) => each(name, 'payersIn', [1], [1, 2, 3], 'FR-030-07')),
    ...each('payerByWord', 'paymentsIn', [11], [11, 12, 13, 14], 'FR-030-10'),
    { id: 'uses: payerByWord of rows that all have one as it is written', entry: 'paymentsIn', input: { ids: [12, 14] }, uses: { payerByWord: {} }, verifies: ['FR-001-03', 'FR-001-06'] },
    { id: 'payersRead: a relation of a text, read in the method', entry: 'payersRead', input: {}, verifies: ['FR-001-06'] },
    { id: 'paymentsRead: a relation of a text to one row, read in the method', entry: 'paymentsRead', input: {}, verifies: ['FR-001-06'] },
  ]
    .map((c) => ({ ...c, differs: 'PostgreSQL and MySQL write a number and a time with the digits of the column, and SQLite with those of the value' })),
  // Of a boolean, of a float, and of both.
  // Of names that a language, or the code it calls, has for something else.
  ...['return', 'match', 'async'].flatMap((name) => each(name, 'match', [1], [1, 2], 'FR-030-07')),
  ...each('yield', 'yield', [11], [11, 12, 13], 'FR-030-10'),
  ...each('is', 'is', [1], [1, 2, 3], 'FR-030-10'),
  ...['import', 'from'].flatMap((name): readonly ExecCase[] => [['w1'], ['w1', 'w2']].map((words) => ({ id: `uses: ${name} of ${words.length} words`, entry: 'global', input: { words }, uses: { [name]: {} }, verifies: ['FR-030-02', 'FR-030-07'] }))),
  ...['lampsByLit', 'lampsByLevel', 'lampsByBoth', 'lastLampByBoth'].flatMap((name) => each(name, 'switchesIn', [1], [1, 2, 3, 4], 'FR-030-07')),
  // Of its own conditions, the keys and the filter of its model: in this order, but where the keys are joined.
  ...each('keptBookings', 'slotsIn', [2], [1, 2, 3], 'FR-030-07'),
  ...['queriedById', 'queriedByAt', 'queriedByRoom', 'lastQueriedByAt', 'lastQueriedByRoom'].flatMap((name) => each(name, 'slotsIn', [1], [1, 2, 3], 'FR-030-07')),
  { id: 'uses: every relation of a user', entry: 'usersIn', input: { ids: [1, 2] }, uses: { fittingPosts: {}, freedPosts: {}, latestNote: {}, livePosts: {}, modelSubtitlePosts: {}, namedPosts: {}, notes: {}, perParentPosts: {}, postCount: {}, posts: {}, tableTitlePosts: {}, topPosts: {}, uncappedPosts: {}, unnarrowedPosts: {} }, verifies: ['FR-030-01', 'FR-030-05'] },
  { id: 'uses: other relations of the rows of the same method', entry: 'usersIn', input: { ids: [1, 2, 3] }, uses: { notes: {}, topPosts: {} }, verifies: ['FR-030-02', 'FR-030-03'] },
  { id: 'uses: a relation to a model with a filter, whose rows it leaves out', entry: 'usersIn', input: { ids: [1, 3] }, uses: { notes: {} }, verifies: ['FR-030-08'] },
  { id: 'uses: three levels, each by one statement', entry: 'usersIn', input: { ids: [1, 2, 3] }, uses: { livePosts: { author: { notes: {} }, tags: {} } }, verifies: ['FR-030-04', 'FR-030-05'] },
  { id: 'uses: the relations of one row', entry: 'userOf', input: { id: 1 }, uses: { livePosts: { tags: {} } }, verifies: ['FR-030-04', 'FR-030-05'] },
  { id: 'uses: of no row', entry: 'usersIn', input: { ids: [99] }, uses: { livePosts: {} }, verifies: ['FR-001-04'] },
  { id: 'uses: of a row that is not there', entry: 'userOf', input: { id: 99 }, uses: { livePosts: {} }, verifies: ['FR-001-04'] },
  { id: 'uses: of rows whose keys are all null', entry: 'profilesIn', input: { ids: [1, 2] }, uses: { mentor: {} }, verifies: ['FR-001-04', 'FR-004-03'] },
  { id: 'uses: of rows of which one has a key', entry: 'profilesIn', input: { ids: [1, 2, 3] }, uses: { mentor: { items: {} } }, verifies: ['FR-001-05', 'FR-004-03'] },
  { id: 'uses: none is found, and it is not read again', entry: 'usersIn', input: { ids: [3] }, uses: { livePosts: {} }, verifies: ['FR-004-03'] },
];
