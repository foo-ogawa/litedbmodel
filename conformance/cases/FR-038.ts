/** A value that reads as SQL is a value, wherever a call gives one. */
import type { ExecCase, GuardCase } from '../harness';

const WORDS_STATE = 'SELECT id, word, note FROM conf_words ORDER BY id';
const USES_STATE = 'SELECT id, word FROM conf_word_uses ORDER BY id';
const write = { writes: true, dbState: [WORDS_STATE, USES_STATE] } as const;

/** Each is the key of a word of the seed. */
const [EITHER, SECOND, MARKS] = ["' OR '1'='1", "'; DROP TABLE conf_words; --", '? $1 :word %s /* "`'];
/** And these are of none. */
const [CLOSED, UNION] = ["x') OR (1=1", "' UNION SELECT word, note FROM conf_words --"];
/** A backslash before a quote in a bound value. */
const ESCAPED = "\\' OR 1=1 -- ";

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  { id: 'wordsLike: values that are SQL, of rows', entry: 'wordsLike', input: { word: EITHER, words: [SECOND, MARKS], unlike: EITHER }, verifies: ['FR-038-02'] },
  { id: 'wordsLike: values that are SQL, of no row', entry: 'wordsLike', input: { word: UNION, words: [CLOSED], unlike: MARKS }, verifies: ['FR-038-02'] },
  { id: 'wordsLike: a value that would escape its quote', entry: 'wordsLike', input: { word: ESCAPED, words: [ESCAPED, 'none'], unlike: ESCAPED }, verifies: ['FR-038-02'] },
  { id: 'wordsWithUses: the keys of a relation are SQL', entry: 'wordsWithUses', input: { words: [EITHER, SECOND, MARKS, CLOSED] }, relationFields: { uses: ['id', 'word'] }, verifies: ['FR-038-02'] },
  { id: 'wordsByTemplate: values that are SQL, of rows', entry: 'wordsByTemplate', input: { word: EITHER, words: [SECOND], use: MARKS }, verifies: ['FR-038-02'] },
  { id: 'wordsByTemplate: values that are SQL, of no row', entry: 'wordsByTemplate', input: { word: UNION, words: [CLOSED], use: CLOSED }, verifies: ['FR-038-02'] },
  { id: 'writeWord: values that are SQL', entry: 'writeWord', input: { word: CLOSED, id: 5, note: EITHER, renamed: UNION, gone: SECOND }, ...write, verifies: ['FR-038-02', 'SEC-1'] },
  { id: 'writeWord: values that would escape their quote', entry: 'writeWord', input: { word: ESCAPED, id: 5, note: ESCAPED, renamed: `${ESCAPED}2`, gone: ESCAPED }, ...write, verifies: ['FR-038-02'] },
  { id: 'writeWord: a value that is SQL, of no row', entry: 'writeWord', input: { word: CLOSED, id: 5, note: 'w5', renamed: 'renamed', gone: UNION }, ...write, verifies: ['FR-038-02'] },
  {
    id: 'writeWords: batches of values that are SQL',
    entry: 'writeWords',
    input: {
      rows: [{ word: CLOSED, id: 5, note: MARKS }, { word: UNION, id: 6, note: 'w6' }],
      changed: [{ word: EITHER, id: 2, note: SECOND }, { word: 'none', id: 7, note: 'w7' }],
      saved: [{ word: MARKS, id: 4, note: EITHER }, { word: 'saved', id: 8, note: UNION }],
      uses: [{ id: 1, word: SECOND }, { id: 4, word: CLOSED }],
      gone: [SECOND, UNION],
    },
    ...write,
    verifies: ['FR-038-02'],
  },
];

// @implements GEN-2
export const guard: readonly GuardCase[] = [];
