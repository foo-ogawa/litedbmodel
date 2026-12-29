/** The keys a write gives back, of every kind the databases have, in methods that are generated. */

import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../../src/index';

@model('wk_items')
class KeyModel extends DBModel {
  @column.bigint({ primaryKey: true }) a!: bigint;
  @column.datetime({ primaryKey: true }) at!: string;
  @column.boolean({ primaryKey: true }) b!: boolean;
  @column.uuid({ primaryKey: true }) u!: string;
  @column.date({ primaryKey: true }) d!: string;
  @column.text() t?: string | null;
}
export const Key = KeyModel as typeof KeyModel & ColumnsOf<KeyModel>;

export class KeysRepo {
  @behavior static async read(a: bigint) {
    return await Key.find([[Key.a, a]]);
  }
  @behavior static async create(a: bigint, at: string, u: string, d: string) {
    return await Key.create([[Key.a, a], [Key.at, at], [Key.b, true], [Key.u, u], [Key.d, d], [Key.t, 'x']], { returning: true });
  }
  @behavior static async createMany(rows: { a: bigint; at: string; u: string; d: string }[]) {
    return await Key.createMany(rows.map((r) => [[Key.a, r.a], [Key.at, r.at], [Key.b, true], [Key.u, r.u], [Key.d, r.d]]), { returning: true });
  }
  @behavior static async update(a: bigint, t: string) {
    return await Key.update([[Key.a, a]], [[Key.t, t]], { returning: true });
  }
  @behavior static async updateKept(a: bigint, t: string) {
    return await Key.update([[Key.a, a]], [[Key.a, a], [Key.t, t]], { returning: true });
  }
  @behavior static async updateMany(rows: { a: bigint; at: string; b: boolean; u: string; d: string; t: string }[]) {
    return await Key.updateMany(rows.map((r) => [[Key.a, r.a], [Key.at, r.at], [Key.b, r.b], [Key.u, r.u], [Key.d, r.d], [Key.t, r.t]]), { keyColumns: [Key.a, Key.at, Key.b, Key.u, Key.d], returning: true });
  }
  @behavior static async remove(a: bigint) {
    return await Key.delete([[Key.a, a]], { returning: true });
  }
  @behavior static async rename(a: bigint, t: string) {
    const written = await Key.update([[Key.a, a]], [[Key.t, t]], { returning: true });
    return await Key.findById(written);
  }
}

@model('wk_notes')
class NoteModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id!: bigint;
  @column.text() code!: string;
  @column.text() t?: string | null;
}
export const Note = NoteModel as typeof NoteModel & ColumnsOf<NoteModel>;

@model('wk_codes')
class CodeModel extends DBModel {
  @column.text({ primaryKey: true }) code!: string;
  @column.bigint({ primaryKey: true }) n!: bigint;
  @column.text() t?: string | null;
}
export const Code = CodeModel as typeof CodeModel & ColumnsOf<CodeModel>;

/** The keys of the rows that are created, by where each comes from: the call, the database, a row that is there. */
export class MadeRepo {
  @behavior static async made(code: string) {
    return await Note.create([[Note.code, code]], { returning: true });
  }
  @behavior static async madeThenRead(code: string) {
    const made = await Note.create([[Note.code, code]], { returning: true });
    return await Note.findById(made);
  }
  @behavior static async madeMany(rows: { code: string; t?: string }[]) {
    return await Note.createMany(rows.map((r) => [[Note.code, r.code], [Note.t, r.t]]), { returning: true });
  }
  @behavior static async own(id: bigint, code: string) {
    return await Note.create([[Note.id, id], [Note.code, code]], { returning: true });
  }
  @behavior static async ownMany(rows: { id: bigint; code: string }[]) {
    return await Note.createMany(rows.map((r) => [[Note.id, r.id], [Note.code, r.code]]), { returning: true });
  }
  @behavior static async byId(id: bigint, code: string) {
    return await Note.create([[Note.id, id], [Note.code, code]], { onConflict: Note.id, onConflictUpdate: 'all', returning: true });
  }
  @behavior static async byCode(code: string, t: string) {
    return await Note.create([[Note.code, code], [Note.t, t]], { onConflict: Note.code, onConflictUpdate: [Note.t], returning: true });
  }
  @behavior static async byCodes(rows: { code: string; t: string }[]) {
    return await Note.createMany(rows.map((r) => [[Note.code, r.code], [Note.t, r.t]]), { onConflict: Note.code, onConflictUpdate: [Note.t], returning: true });
  }
  @behavior static async orIgnore(code: string) {
    return await Note.create([[Note.code, code]], { onConflict: Note.code, onConflictIgnore: true, returning: true });
  }
  /** The ones that are there, or come twice, are left out. */
  @behavior static async madeOrIgnore(rows: { code: string; t?: string }[]) {
    return await Note.createMany(rows.map((r) => [[Note.code, r.code], [Note.t, r.t]]), { onConflict: Note.code, onConflictIgnore: true, returning: true });
  }
  @behavior static async givenManyOrIgnore(rows: { code: string; n: bigint }[]) {
    return await Code.createMany(rows.map((r) => [[Code.code, r.code], [Code.n, r.n]]), { onConflict: [Code.code, Code.n], onConflictIgnore: true, returning: true });
  }
  /** The database makes the id of a record that has none. */
  @behavior static async idOrMade(rows: { id: bigint | null; code: string }[]) {
    return await Note.createMany(rows.map((r) => [[Note.id, r.id as bigint], [Note.code, r.code]]), { returning: true });
  }
  @behavior static async idOrLeftOut(rows: { id?: bigint; code: string }[]) {
    return await Note.createMany(rows.map((r) => [[Note.id, r.id], [Note.code, r.code]]), { returning: true });
  }
  @behavior static async given(code: string, n: bigint) {
    return await Code.create([[Code.code, code], [Code.n, n]], { returning: true });
  }
  @behavior static async givenThenRead(code: string, n: bigint) {
    const given = await Code.create([[Code.code, code], [Code.n, n], [Code.t, 'x']], { returning: true });
    return await Code.findById(given);
  }
  @behavior static async givenMany(rows: { code: string; n: bigint; t?: string }[]) {
    return await Code.createMany(rows.map((r) => [[Code.code, r.code], [Code.n, r.n], [Code.t, r.t]]), { returning: true });
  }
  @behavior static async givenByKey(code: string, n: bigint, t: string) {
    return await Code.create([[Code.code, code], [Code.n, n], [Code.t, t]], { onConflict: [Code.code, Code.n], onConflictUpdate: [Code.t], returning: true });
  }
  @behavior static async givenOrIgnore(code: string, n: bigint) {
    return await Code.create([[Code.code, code], [Code.n, n]], { onConflict: [Code.code, Code.n], onConflictIgnore: true, returning: true });
  }
}
