/** A model whose column `doc` is declared JSON, read whole, and by methods that read the column too. */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, DBModel, model, type ColumnsOf } from '../../src';

@model('json_rows')
class NoteModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.json<unknown>() doc?: unknown;
  @column.datetime() at?: string;
}
export const Note = NoteModel as typeof NoteModel & ColumnsOf<NoteModel>;

export class Notes {
  @behavior static async all() {
    return await Note.find([], { order: Note.id.asc() });
  }
  /** `at` is read here, so the rows are models only when the method gives them. */
  @behavior static async since(at: string) {
    const notes = await Note.find([], { order: Note.id.asc() });
    return notes.filter((n) => n.at === at);
  }
}
