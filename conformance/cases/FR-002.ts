import type { ExecCase } from '../harness';

const tags = ['SELECT id, post_id, label FROM conf_tags ORDER BY id'];
const stamps = [
  'SELECT id FROM conf_stamps ORDER BY id',
  "SELECT id FROM conf_stamps WHERE at = '2026-06-01 03:00:00' ORDER BY id",
  "SELECT id FROM conf_stamps WHERE at = '2026-06-01 04:30:00' ORDER BY id",
  "SELECT id FROM conf_stamps WHERE at = '2026-06-02 00:00:00' ORDER BY id",
];
const newTags = [
  { id: 2147483647, post_id: 12, label: null },
  { id: 2147483646, post_id: 10, label: 'first' },
  { id: 103, post_id: 11, label: 'first' },
];
const changes = [
  { id: 1, at: '2026-06-01 04:30:00' },
  { id: 2, at: '2026-06-02 00:00:00' },
  { id: 3, at: '2026-06-01 03:00:00' },
];
const min = -9223372036854775808n;
const max = 9223372036854775807n;
const high = 9007199254740993n;
const inserts = [
  { id: high + 2n, n: null, body: 'new' },
  { id: high + 3n, n: max, body: null },
];
const updates = [
  { id: high, n: null, body: 'changed' },
  { id: high + 1n, n: min, body: null },
];
const bigWrite = {
  writes: true, dbState: ['SELECT id, n, body FROM conf_bigs ORDER BY id'], verifies: ['FR-002-03'],
};
const files = {
  writes: true, dbState: ['SELECT id, LENGTH(body) AS bytes FROM conf_files ORDER BY id'], verifies: ['FR-002-05'],
};
const sought = 'AP+A';
const other = 'AP+B';
const fileRows = [{ id: 1, body: other }, { id: 2, body: null }, { id: 3, body: sought }, { id: 4, body: 'AA==' }];
/** `\x41` and `\101\` as they are written, zero bytes, no UTF-8, nothing, and `A`, which an escape in the first two would read as. */
const escaped = ['5c783431', '5c3130315c', '00ff41', '410042', 'ff', '', '41'].map((hex, i) => ({ id: i + 1, body: Buffer.from(hex, 'hex').toString('base64') }));
const blobs = { writes: true, dbState: ['SELECT part, note FROM conf_blobs ORDER BY note'], verifies: ['FR-002-05'] };
// The last names no row: its bytes and its number are of two.
const notes = [{ data: sought, part: 2, note: 'x' }, { data: 'AA==', part: 1, note: 'y' }, { data: other, part: 2, note: 'z' }];

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  ...[1, 2, 3].flatMap((size): ExecCase[] => {
    const ids = [12, 11, 10].slice(0, size);
    return [
      { id: `postsByIds: list length ${size}`, entry: 'postsByIds', input: { ids }, verifies: ['FR-002-02', 'SQL-2'] },
      { id: `postsOfIds: list length ${size}`, entry: 'postsOfIds', input: { ids }, verifies: ['FR-002-06', 'SQL-2'] },
      { id: `usersWithPostsByIds: parent count ${size}`, entry: 'usersWithPostsByIds',
        input: { ids: [1, 2, 3].slice(0, size) }, verifies: ['FR-002-07'] },
      { id: `createTags: list length ${size}`, entry: 'createTags', input: { rows: newTags.slice(0, size) },
        writes: true, dbState: tags, verifies: ['FR-002-08', 'SQL-2'] },
      { id: `moveStamps: list length ${size}`, entry: 'moveStamps', input: { rows: changes.slice(0, size) },
        writes: true, dbState: stamps, verifies: ['FR-002-09', 'SQL-2'] },
    ];
  }),
  ...[min, max].map((n) => ({
    id: `bigsOfN: scalar ${n}`, entry: 'bigsOfN', input: { n }, verifies: ['FR-002-03'],
  })),
  { id: 'bigsOfNs: repeated maximum and minimum', entry: 'bigsOfNs', input: { ns: [max, min, max] }, verifies: ['FR-002-03'] },
  ...[high, high + 1n].map((id) => ({
    id: `bigOf: scalar key ${id}`, entry: 'bigOf', input: { id }, verifies: ['FR-002-03'],
  })),
  { id: 'bigsOfIds: repeated key and null fields', entry: 'bigsOfIds',
    input: { ids: [high + 1n, high, high] }, verifies: ['FR-002-03'] },
  ...inserts.map((input) => ({ id: `createBig: scalar key ${input.id}`, entry: 'createBig', input, ...bigWrite })),
  { id: 'createBigs: null number and null text', entry: 'createBigs', input: { rows: inserts }, ...bigWrite },
  ...updates.map((input) => ({ id: `changeBig: scalar key ${input.id}`, entry: 'changeBig', input, ...bigWrite })),
  { id: 'changeBigs: swap null and non-null numbers', entry: 'changeBigs', input: { rows: updates }, ...bigWrite },
  ...[high, 2n].map((id) => ({ id: `removeBig: scalar key ${id}`, entry: 'removeBig', input: { id }, ...bigWrite })),
  { id: 'removeBigs: repeated key', entry: 'removeBigs', input: { ids: [high, 2n, high] }, ...bigWrite },
  ...changes.slice(1).map(({ at }) => ({
    id: `stampsAt: scalar ${at}`, entry: 'stampsAt', input: { at }, verifies: ['FR-002-03'],
  })),
  { id: 'stampsIn: repeated time', entry: 'stampsIn',
    input: { times: [changes[1]!.at, changes[2]!.at, changes[1]!.at] }, verifies: ['FR-002-03'] },
  ...[10, 99].map((id) => ({
    id: `postsOfIdOrSql: a list of ${id} and SQL`, entry: 'postsOfIdOrSql', input: { id }, verifies: ['FR-002-05'],
  })),
  { id: 'postsOfTitleOrSql: a list of a text and SQL', entry: 'postsOfTitleOrSql', input: { title: 'a1' }, verifies: ['FR-002-05'] },
  { id: 'postsOfNeitherTitle: not in a list of a text and SQL', entry: 'postsOfNeitherTitle', input: { title: 'a1' }, verifies: ['FR-002-05'] },
  ...[[10], [10, 12]].flatMap((ids): ExecCase[] => [
    { id: `postsInSql: a list of ${ids.length} in SQL`, entry: 'postsInSql', input: { ids }, verifies: ['FR-002-02'] },
    { id: `postsNotInSql: a list of ${ids.length} in SQL`, entry: 'postsNotInSql', input: { ids }, verifies: ['FR-002-02'] },
  ]),
  { id: 'removeTagsInSql: a list in SQL', entry: 'removeTagsInSql', input: { ids: [100, 102] }, writes: true, dbState: tags, verifies: ['FR-002-02'] },
  { id: 'removeTagsNotInSql: a list in SQL', entry: 'removeTagsNotInSql', input: { ids: [100, 102] }, writes: true, dbState: tags, verifies: ['FR-002-02'] },
  { id: 'blobsOfKeys: keys of bytes and a number', entry: 'blobsOfKeys',
    input: { keys: [{ data: sought, part: 2 }, { data: other, part: 1 }, { data: 'AA==', part: 2 }] }, verifies: ['FR-002-05'] },
  { id: 'blobsOfSomeKeys: keys of bytes and a number, some without one', entry: 'blobsOfSomeKeys',
    input: { keys: [{ data: sought, part: 2 }, { data: null, part: 2 }, { data: sought, part: null }] }, verifies: ['FR-002-05'] },
  { id: 'bookingsOfKeys: keys of a time and a text, some without one', entry: 'bookingsOfKeys',
    input: { keys: [{ at: '2026-06-01 03:00:00.001001', room: 'a' }, { at: null, room: 'a' }, { at: '2026-06-01 03:00:00.001002', room: null }] }, verifies: ['FR-002-05'] },
  { id: 'noteBlobs: rows named by bytes and a number', entry: 'noteBlobs', input: { rows: notes }, ...blobs },
  // One key: the order of the keys of an update is the database's own.
  { id: 'noteBlobsReturning: the key of the row that was there', entry: 'noteBlobsReturning', input: { rows: [notes[0], notes[2]] }, ...blobs },
  { id: 'filesOfBodies: a list of bytes', entry: 'filesOfBodies',
    input: { rows: fileRows, bodies: [sought, 'AA==', sought] }, ...files },
  ...(['filesOfBodies', 'filesNotOfBodies', 'removeFilesOfBodies', 'removeFilesNotOfBodies'] as const).flatMap((entry): ExecCase[] => [
    ...(entry === 'filesOfBodies' ? [] : [{ id: `${entry}: a list of bytes`, entry,
      input: { rows: fileRows, bodies: [sought, 'AA==', sought] }, ...files }]),
    { id: `${entry}: an empty list of bytes`, entry, input: { rows: fileRows, bodies: [] }, ...files },
  ]),
  { id: 'createFiles: distinct binary bodies and null', entry: 'createFiles',
    input: { rows: [{ id: 1, body: other }, { id: 2, body: null }, { id: 3, body: sought }], sought }, ...files },
  ...escaped.map((row, i): ExecCase => ({ id: `createFile: bytes that a text would lose, ${i + 1}`, entry: 'createFile', input: row, ...files })),
  { id: 'createFiles: bytes that a text would lose', entry: 'createFiles', input: { rows: escaped, sought: escaped[0].body }, ...files },
  { id: 'filesOfBodies: bytes that a text would lose', entry: 'filesOfBodies', input: { rows: escaped, bodies: escaped.slice(0, 6).map((row) => row.body) }, ...files },
  { id: 'replaceFiles: skip missing key and replace existing body', entry: 'replaceFiles',
    input: { id: 4, body: other, rows: [{ id: 5, body: other }, { id: 4, body: sought }], sought }, ...files },
];
