/** What a model declares for its statements — a filter, an order — applies to a call that does not write it: `ConfNote` keeps the rows that are not archived, `ConfEntry` gives the newest first. */
import { NOTES_STATE, type ExecCase } from '../harness';

const note = ['id', 'author_id', 'body', 'archived'];
const write = { writes: true, dbState: [NOTES_STATE], verifies: ['FR-026-02'] } as const;

// Of the notes, 2 (of author 1) and 4 (of author 3) are archived.
// @implements GEN-2
export const exec: readonly ExecCase[] = [
  // The filter: each read.
  { id: 'notesByAuthor: every row of the author is left out by the default filter', entry: 'notesByAuthor', input: { authorId: 3 }, verifies: ['FR-026-02'] },
  { id: 'countNotesOf: the default filter applies to a count', entry: 'countNotesOf', input: { authorId: 1 }, verifies: ['FR-026-02'] },
  { id: 'countNotesOf: every row is left out', entry: 'countNotesOf', input: { authorId: 3 }, verifies: ['FR-026-02'] },
  { id: 'newestNoteOf: the newest row is left out by the default filter', entry: 'newestNoteOf', input: { authorId: 1 }, verifies: ['FR-026-02'] },
  { id: 'newestNoteOf: every row is left out', entry: 'newestNoteOf', input: { authorId: 3 }, verifies: ['FR-026-02'] },
  { id: 'notesOfIds: keys of rows the default filter leaves out', entry: 'notesOfIds', input: { ids: [1, 2, 3, 4] }, verifies: ['FR-026-02'] },
  { id: 'usersWithFilteredRelations: the default filter of the model a relation reads', entry: 'usersWithFilteredRelations', input: {}, relationFields: { livePosts: ['id', 'author_id', 'title', 'status', 'created_at'], notes: ['id', 'author_id', 'body', 'archived'], latestNote: ['id', 'author_id', 'body', 'archived'] }, verifies: ['FR-026-02'] },
  { id: 'readersWithNotes: the relations of one row that read a model with a default filter', entry: 'readersWithNotes', input: {}, relationFields: { sameNote: note, ownNote: note, ownNotes: note }, verifies: ['FR-026-02'] },
  { id: 'readerWithNotes: of a parent read by itself, a relation whose row is left out', entry: 'readerWithNotes', input: { id: 2 }, verifies: ['FR-026-02'] },
  { id: 'readerWithNotes: of a parent read by itself, every row of its author is left out', entry: 'readerWithNotes', input: { id: 3 }, verifies: ['FR-026-02'] },
  // The filter: each write of rows that are there.
  { id: 'renameNote: the only row given is left out by the default filter', entry: 'renameNote', input: { body: 'renamed', id: 4 }, ...write },
  { id: 'renameNotes: of the rows given, one is left out', entry: 'renameNotes', input: { rows: [{ id: 3, body: 'three' }, { id: 4, body: 'four' }] }, ...write },
  { id: 'removeNote: the only row given is left out by the default filter', entry: 'removeNote', input: { id: 4 }, ...write },
  { id: 'removeNotes: of the rows given, two are left out', entry: 'removeNotes', input: { ids: [2, 3, 4] }, ...write },
  // The order.
  { id: 'entriesInOrder: the order of the call replaces that of the model', entry: 'entriesInOrder', input: {}, verifies: ['FR-026-03'] },
];
