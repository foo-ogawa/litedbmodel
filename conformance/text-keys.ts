/**
 * Keys and batches of the columns `@column.text()` declares: a `CHAR(n)`, an `ENUM`, a `VARCHAR` and a `TEXT`. Generated for
 * PostgreSQL into every language (gen-livedb.ts `generateLanguageModules`), where the four are different types; each
 * language's test creates the tables. The last two methods number their placeholders, which PostgreSQL alone has.
 */
// @implements REL-1-1, SQL-2
import 'reflect-metadata';
import { behavior, type Float } from 'behavior-contracts';
import { column, DBModel, hasMany, model, sql, type ColumnsOf } from '../src';

/** `code` is a CHAR(6), `kind` an ENUM, `name` a VARCHAR and `note` a TEXT. */
// @implements REL-1-1, REL-2
@model('tk_codes')
class CodeModel extends DBModel {
  @column.text({ primaryKey: true }) code?: string;
  @column.text() kind?: string;
  @column.text() name?: string;
  @column.text() note?: string;

  @hasMany(() => [Code.code, Item.code], { order: () => Item.id.asc() })
  declare byCode: Promise<ItemModel[]>;
  @hasMany(() => [Code.kind, Item.kind], { order: () => Item.id.asc() })
  declare byKind: Promise<ItemModel[]>;
  @hasMany(() => [[Code.code, Item.code], [Code.kind, Item.kind]], { order: () => Item.id.asc() })
  declare byBoth: Promise<ItemModel[]>;
  @hasMany(() => [[Code.name, Item.name], [Code.note, Item.note]], { order: () => Item.id.asc() })
  declare byText: Promise<ItemModel[]>;
  @hasMany(() => [Code.code, Item.code], { order: () => Item.id.asc(), limit: 1 })
  declare first: Promise<ItemModel[]>;
  @hasMany(() => [[Code.kind, Item.kind], [Code.name, Item.name]], { order: () => Item.id.asc(), limit: 1 })
  declare firstOfBoth: Promise<ItemModel[]>;
  @hasMany(() => [[Code.code, NewItem.code], [Code.kind, NewItem.kind]], { order: () => NewItem.id.asc() })
  declare newItems: Promise<NewItemModel[]>;
}
// @implements MODEL-1
export const Code = CodeModel as typeof CodeModel & ColumnsOf<CodeModel>;

// @implements REL-1-1
@model('tk_items')
class ItemModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() code?: string;
  @column.text() kind?: string;
  @column.text() name?: string;
  @column.text() note?: string;
}
// @implements MODEL-1
export const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

/** A query (PostgreSQL): a CHAR(n) or an ENUM it gives as text is the key of a relation of several columns too. */
// @implements QM-1, REL-1-1
@model('new_items')
class NewItemModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.text() code?: string;
  @column.text() kind?: string;
  static QUERY = sql`SELECT id, concat(code) AS code, kind::text AS kind FROM tk_items WHERE kind = ${'new'}`;
}
// @implements MODEL-1
export const NewItem = NewItemModel as typeof NewItemModel & ColumnsOf<NewItemModel>;

/** A `TEXT[]` column declared as a text: reading it fails in every language (`@column.stringArray()` declares an array). */
// @implements GEN-12
@model('tk_tagged')
class TaggedModel extends DBModel {
  @column.bigint() id?: bigint;
  @column.text() tags?: string;
}
// @implements MODEL-1
export const Tagged = TaggedModel as typeof TaggedModel & ColumnsOf<TaggedModel>;

/** A `JSONB` column a string argument is written to: in Go, Python, PHP and Rust the string is the text of the document. */
// @implements GEN-12-4
@model('tk_docs')
class DocModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.json<string>() doc?: string;
}
// @implements MODEL-1
export const Doc = DocModel as typeof DocModel & ColumnsOf<DocModel>;

/** The texts of numbers, in a column of each type: `kind` is an ENUM, `code` a CHAR(6). */
// @implements COND-12
@model('tk_numbers')
class NumberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() kind?: string;
  @column.text() code?: string;
  @column.text() name?: string;
  @column.text() note?: string;
}
// @implements MODEL-1
export const NumberText = NumberModel as typeof NumberModel & ColumnsOf<NumberModel>;

// @implements GEN-11
interface NewDoc { id: bigint; doc: string }
// @implements GEN-11
interface NewCode { code: string; kind: string; name: string; note: string }
// @implements GEN-11
interface CodeName { code: string; kind: string; name: string }
// @implements GEN-11
interface CodeKind { code: string; kind: string }

// @implements GEN-1, REL-1-1, SQL-2
export class TextKeys {
  // @implements REL-1-1, REL-3
  @behavior static async load() {
    const codes = await Code.find([], { order: Code.code.asc() });
    for (const code of codes) {
      await code.byCode;
      await code.byKind;
      await code.byBoth;
      await code.byText;
      await code.first;
      await code.firstOfBoth;
    }
    return codes;
  }

  // @implements REL-1-1, QM-1
  @behavior static async loadNew() {
    const codes = await Code.find([], { order: Code.code.asc() });
    for (const code of codes) await code.newItems;
    return codes;
  }

  // @implements SQL-2
  @behavior static async byCodes(codes: string[]) {
    return await Code.find([[Code.code, codes]], { order: Code.code.asc() });
  }

  // @implements SQL-2
  @behavior static async byKinds(kinds: string[]) {
    return await Code.find([[Code.kind, kinds]], { order: Code.code.asc() });
  }

  // @implements SQL-2
  @behavior static async add(rows: NewCode[]) {
    await Code.createMany(rows.map((r) => [[Code.code, r.code], [Code.kind, r.kind], [Code.name, r.name], [Code.note, r.note]] as const));
  }

  /** The rows of a code and a kind. */
  // @implements CRUD-6, SQL-2
  @behavior static async rename(rows: CodeName[]) {
    await Code.updateMany(rows.map((r) => [[Code.code, r.code], [Code.kind, r.kind], [Code.name, r.name]] as const), { keyColumns: [Code.code, Code.kind] });
  }

  // @implements CRUD-6, SQL-2
  @behavior static async setKinds(rows: CodeKind[]) {
    await Code.updateMany(rows.map((r) => [[Code.code, r.code], [Code.kind, r.kind]] as const), { keyColumns: Code.code });
  }

  // @implements GEN-12-4
  @behavior static async addDocs(id: bigint, doc: string, rows: NewDoc[]) {
    await Doc.create([[Doc.id, id], [Doc.doc, doc]]);
    await Doc.createMany(rows.map((r) => [[Doc.id, r.id], [Doc.doc, r.doc]] as const));
  }

  // @implements GEN-12
  @behavior static async tagsAsText() {
    return await Tagged.find([], { select: 'id, tags' });
  }

  /** An integer for a column of each type. */
  // @implements COND-12, SQL-2
  @behavior static async numbersOf(n: bigint) {
    return await NumberText.find([sql`${NumberText.kind} = ${n}`, sql`${NumberText.code} = ${n}`, sql`${NumberText.name} = ${n}`, sql`${NumberText.note} = ${n}`]);
  }

  // @implements COND-12, SQL-2
  @behavior static async fractionsOf(name: Float, note: Float) {
    return await NumberText.find([sql`${NumberText.name} = ${name}`, sql`${NumberText.note} = ${note}`]);
  }

  // @implements COND-12, SQL-2
  @behavior static async fractionsIn(names: Float[]) {
    return await NumberText.find([sql`${NumberText.name} IN (${names})`], { order: NumberText.id.asc() });
  }

  /** The placeholders are not in the order of the values, one is used twice, and those in a text and in a comment are none. */
  // @implements RAW-2
  @behavior static async numbered(name: string, note: string) {
    return await Code.query("SELECT code, kind, name, note FROM tk_codes WHERE note = $2 AND name = $1 AND name || '$3 ?' = $1 || '$3 ?' /* $4 ? */ ORDER BY code", [name, note]);
  }

  // @implements RAW-2
  @behavior static async renumber(name: string, note: string) {
    await DBModel.execute('UPDATE tk_codes SET note = $2 WHERE name = $1', [name, note]);
  }
}
