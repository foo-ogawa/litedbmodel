/** What a call leaves out keeps its value or gets the default of the database; a null given is compared or written as null. */
import type { ExecCase, GuardCase } from '../harness';

const SETTINGS_STATE = 'SELECT id, label, note, amount FROM conf_settings ORDER BY id';
const write = { writes: true, dbState: [SETTINGS_STATE] } as const;

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  // An UPDATE: 1 has a value in every column.
  { id: 'changeSetting: every column that may be left out is', entry: 'changeSetting', input: { id: 1, note: 'new' }, ...write, verifies: ['FR-025-02'] },
  { id: 'changeSetting: one is left out', entry: 'changeSetting', input: { id: 1, note: 'new', amount: 9 }, ...write, verifies: ['FR-025-02', 'COND-6-01'] },
  { id: 'changeSetting: none is left out', entry: 'changeSetting', input: { id: 1, note: 'new', label: 'x', amount: 9 }, ...write, verifies: ['FR-025-02'] },
  { id: 'changeSetting: a null is written, beside what is left out', entry: 'changeSetting', input: { id: 1, note: null }, ...write, verifies: ['FR-025-05'] },
  { id: 'changeSettings: each row leaves out other columns, and one writes null', entry: 'changeSettings', input: { rows: [{ id: 1, note: null, amount: 9 }, { id: 2, note: 'new', label: 'x' }, { id: 3, note: 'n' }] }, ...write, verifies: ['FR-025-02', 'FR-025-05', 'COND-6-01'] },
  { id: 'changeSettings: every row leaves out the same columns', entry: 'changeSettings', input: { rows: [{ id: 1, note: null }, { id: 2, note: 'new' }] }, ...write, verifies: ['FR-025-02'] },
  // An INSERT.
  { id: 'createDefaultSetting: a column is given its default', entry: 'createDefaultSetting', input: { id: 5, note: 'n5' }, ...write, verifies: ['FR-014-03'] },
  { id: 'createDefaultSettings: a column of a batch is given its default', entry: 'createDefaultSettings', input: { rows: [{ id: 5, note: 'n5' }, { id: 6, note: 'n6' }] }, ...write, verifies: ['FR-014-03'] },
  { id: 'createSetting: every column that may be left out is', entry: 'createSetting', input: { id: 5, note: 'n5' }, ...write, verifies: ['FR-025-07'] },
  { id: 'createSetting: one is left out', entry: 'createSetting', input: { id: 5, note: 'n5', label: 'x' }, ...write, verifies: ['FR-025-07'] },
  { id: 'createSetting: a null is written, not the default', entry: 'createSetting', input: { id: 5, note: null, label: 'x', amount: 9 }, ...write, verifies: ['FR-025-05'] },
  { id: 'createSettings: each row leaves out other columns', entry: 'createSettings', input: { rows: [{ id: 5, label: 'x' }, { id: 6, amount: 9 }, { id: 7 }, { id: 8, label: 'y', amount: 8 }] }, ...write, verifies: ['FR-025-07', 'COND-6-01'] },
  { id: 'createSettings: every row leaves out the same columns', entry: 'createSettings', input: { rows: [{ id: 5 }, { id: 6 }] }, ...write, verifies: ['FR-025-07'] },
  // A condition.
  { id: 'settingsOf: a condition that is null, beside one that is left out', entry: 'settingsOf', input: { note: null }, verifies: ['FR-025-05', 'COND-6-01'] },
  { id: 'settingsOf: a condition that is null, beside one that is not', entry: 'settingsOf', input: { note: null, label: 'b' }, verifies: ['FR-025-05'] },
  { id: 'settingsOf: the same condition with a value', entry: 'settingsOf', input: { note: 'n1' }, verifies: ['FR-025-05'] },
  { id: 'settingsOfEither: one side of an or() is null', entry: 'settingsOfEither', input: { note: null, label: 'a' }, verifies: ['FR-025-05'] },
  { id: 'settingsOfEither: both sides are null', entry: 'settingsOfEither', input: { note: null, label: null }, verifies: ['FR-025-05'] },
  { id: 'countSettings: a condition that is null', entry: 'countSettings', input: { note: null }, verifies: ['FR-025-05'] },
  { id: 'changeSettingsOf: UPDATE where a column is null', entry: 'changeSettingsOf', input: { note: null, amount: 9 }, ...write, verifies: ['FR-025-05'] },
  { id: 'changeSettingsOf: UPDATE to null', entry: 'changeSettingsOf', input: { note: 'n1', amount: null }, ...write, verifies: ['FR-025-05'] },
  { id: 'removeSettingsOf: DELETE where a column is null', entry: 'removeSettingsOf', input: { note: null }, ...write, verifies: ['FR-025-05'] },
  { id: 'removeSettingsOf: DELETE where a column is null, and another is not', entry: 'removeSettingsOf', input: { note: null, label: 'b' }, ...write, verifies: ['FR-025-05'] },
];

// @implements GEN-2
export const guard: readonly GuardCase[] = [];
