/** JSON documents of the caller, written by methods that are generated. */

import { behavior } from 'behavior-contracts';
import { column, DBModel, dbCast, model, SKIP, type ColumnsOf } from '../../../src/index';

export interface Note { text: string; by?: string | null }
export interface Paper {
  title: string;
  /** Not given, it is not in the document. */
  phone?: string;
  /** Not given, it is not in the document; given as null, it is null there. */
  mark?: string | null;
  open?: boolean;
  size?: bigint | null;
  at?: Date;
  place?: { city: string; zip?: string; floor?: bigint | null };
  notes?: Note[];
}

@model('jd_items')
class PaperModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() name?: string | null;
  @column.json<Paper>() doc?: Paper | null;
  @column.json<Paper[]>() docs?: Paper[] | null;
  @column.json<string>() word?: string | null;
}
export const Papers = PaperModel as typeof PaperModel & ColumnsOf<PaperModel>;

/** The same table, whose JSON column the application reads and writes as the text of the document. */
@model('jd_items')
class TextModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() doc?: string | null;
}
export const Texts = TextModel as typeof TextModel & ColumnsOf<TextModel>;

export class DocumentsRepo {
  @behavior static async createText(id: bigint, doc: string) {
    await Texts.create([[Texts.id, id], [Texts.doc, doc]]);
  }
  @behavior static async createTexts(rows: { id: bigint; doc: string }[]) {
    await Texts.createMany(rows.map((r) => [[Texts.id, r.id], [Texts.doc, r.doc]] as const));
  }
  @behavior static async updateText(id: bigint, doc: string) {
    await Texts.update([[Texts.id, id]], [[Texts.doc, doc]]);
  }
  /** The text of a document, to a column of documents. */
  @behavior static async castText(id: bigint, doc: string) {
    await Papers.update([[Papers.id, id]], [[Papers.doc, dbCast(doc, 'jsonb')]]);
  }
  @behavior static async create(id: bigint, doc: Paper) {
    await Papers.create([[Papers.id, id], [Papers.doc, doc]]);
  }
  @behavior static async createIf(id: bigint, doc?: Paper) {
    await Papers.create([[Papers.id, id], [Papers.doc, doc ?? SKIP]]);
  }
  @behavior static async upsert(id: bigint, doc: Paper) {
    await Papers.create([[Papers.id, id], [Papers.doc, doc]], { onConflict: Papers.id, onConflictUpdate: [Papers.doc] });
  }
  @behavior static async update(id: bigint, doc: Paper | null, docs: Paper[]) {
    await Papers.update([[Papers.id, id]], [[Papers.doc, doc], [Papers.docs, docs]]);
  }
  @behavior static async createMany(rows: { id: bigint; doc: Paper; docs: Paper[] }[]) {
    await Papers.createMany(rows.map((r) => [[Papers.id, r.id], [Papers.doc, r.doc], [Papers.docs, r.docs]] as const));
  }
  @behavior static async updateMany(rows: { id: bigint; doc?: Paper }[]) {
    await Papers.updateMany(rows.map((r) => [[Papers.id, r.id], [Papers.doc, r.doc ?? SKIP]] as const), { keyColumns: Papers.id });
  }
  @behavior static async updateManyGiven(rows: { id: bigint; doc?: Paper; name?: string }[]) {
    return await Papers.updateMany(rows.map((r) => [[Papers.id, r.id], [Papers.doc, r.doc ?? SKIP], [Papers.name, r.name ?? SKIP]] as const), { keyColumns: Papers.id, returning: true });
  }
  @behavior static async updateTwo(id: bigint, name: string | undefined, other: bigint, otherName: string | undefined) {
    return await Papers.updateMany([[[Papers.id, id], [Papers.name, name ?? SKIP]], [[Papers.id, other], [Papers.name, otherName ?? SKIP]]], { keyColumns: Papers.id, returning: true });
  }
  @behavior static async updateInSlices(rows: { id: bigint; name?: string }[]) {
    for (let i = 0; i < rows.length; i += 2) {
      const slice = rows.slice(i, i + 2);
      await Papers.updateMany(slice.map((r) => [[Papers.id, r.id], [Papers.name, r.name ?? SKIP]] as const), { keyColumns: Papers.id });
    }
  }
  @behavior static async updateSomeInSlices(rows: { id: bigint; word: string; name?: string }[]) {
    for (let i = 0; i < rows.length; i += 2) {
      const slice = rows.slice(i, i + 2);
      await Papers.updateMany(slice.map((r) => [[Papers.id, r.id], [Papers.word, r.word], [Papers.name, r.name ?? SKIP]] as const), { keyColumns: Papers.id });
    }
  }
  /** A text is a document too, and a field of one is a value like any other. */
  @behavior static async word(id: bigint, word: string, doc: Paper) {
    await Papers.update([[Papers.id, id]], [[Papers.word, word], [Papers.name, doc.mark ?? null]]);
  }
}

/** Reads, apart from the writes: one type cannot name both the document that is given and the one that is read. */
export class DocumentReads {
  @behavior static async read(id: bigint) {
    return await Papers.findOne([[Papers.id, id]]);
  }
}
