/**
 * The ways of writing the rows of `createMany` / `updateMany`, conditions and builders that the types take, and the ones
 * they refuse (marked `@ts-expect-error`). Compiled by `npm run types:check`, never run.
 */

// @verifies COND-13, COL-4
import { Column, DBModel, SKIP, column, model, dbNow, dbRaw, type ColumnsOf, sql, type CondsOf, Values, Conditions } from '../../src';

type Pref = { theme: string; n?: number };
@model('users') class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint; @column.text() name?: string; @column.text() email?: string | null; @column.float() score?: number;
  @column.boolean() on?: boolean; @column.datetime() at?: string; @column.date() day?: string; @column.decimal() price?: string; @column.uuid() uid?: string;
  @column.json<Pref>() pref?: Pref; @column.json<Pref[]>() prefs?: Pref[]; @column.json() free?: Record<string, unknown>; @column.passthrough() raw?: unknown;
  @column.stringArray() tags?: string[]; @column.intArray() nums?: number[]; @column.text() kind?: 'a' | 'b';
}
const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;
const K = { keyColumns: User.id };
declare const s: string;
declare const O: { returning: true }; declare const js: Record<string, unknown>;
declare const items: { id: bigint; n: number; name: string; email: string | null; opt?: string; nid?: number; ids: bigint[]; ns: number[]; any: any; unk: unknown; on: boolean; at: Date; k: 'a' | 'b'; pref: Pref }[];
declare const c: boolean; declare const v: bigint[]; declare const row0: (typeof items)[number];
type Plain = { id: number; name: string }; declare const plains: Plain[]; declare const recs: Record<string, any>[]; declare const recu: Record<string, unknown>[];
void User.createMany([[[User.name, 'J'], [User.email, 'j@e']], [[User.name, 'K'], [User.email, 'k@e']]], { returning: true });
void User.updateMany([[[User.id, 1], [User.name, 'J'], [User.email, 'j']], [[User.id, 2], [User.name, 'K'], [User.email, 'k']]], { keyColumns: [User.id], returning: true });
void User.updateMany([[[User.email, 'j'], [User.name, 'J']]], { keyColumns: [User.email] });
void User.createMany([[[User.name, 'J'], [User.email, 'j']], [[User.name, 'K'], [User.email, SKIP]]]);
void User.updateMany([[[User.id, 1], [User.email, 'n'], [User.on, SKIP]], [[User.id, 2], [User.email, SKIP], [User.on, true]]], K);
void User.updateMany(items.map((i) => [[User.id, i.id], [User.name, i.name]]), K);
void User.createMany(items.map((i) => [[User.id, i.id], [User.name, i.name]]));
void User.updateMany(items.map((i) => [[User.id, i.n], [User.name, i.name]]), K);
void User.updateMany(items.map((i) => [[User.id, i.id], [User.name, i.name]] as const), K);
void User.updateMany(items.map((i) => [[User.id, i.id], [User.email, c ? i.email : SKIP]]), K);
void User.updateMany(items.map((i) => [[User.id, i.id], [User.email, i.email ?? null], [User.name, i.opt]]), K);
void User.updateMany(items.map((i) => { return [[User.id, i.id], [User.name, i.name]]; }), K);
void User.updateMany(items.map((i) => [[User.id, i.id], [User.on, i.on], [User.at, i.at], [User.score, i.n]]), K);
void User.updateMany(items.flatMap((i) => [[[User.id, i.id], [User.name, i.name]]]), K);
void User.updateMany(items.filter((i) => i.on).map((i) => [[User.id, i.id], [User.name, i.name]]), K);
void User.updateMany(Array.from(items, (i) => [[User.id, i.id], [User.name, i.name]]), K);
void User.createMany(items.map((i) => i.on ? [[User.id, i.id], [User.name, i.name]] : [[User.id, i.id]]));
void User.createMany([[[User.name, 'J']], [[User.email, 'k'], [User.id, 1n], [User.name, 'K']]]);
void User.createMany([[[User.name, 'J'], ...(c ? [[User.email, 'x'] as const] : [])]]);
{ const rows = items.map((i) => [[User.id, i.id], [User.name, i.name]] as const); void User.updateMany(rows, K); }
{ const rows = [[[User.id, 1n], [User.name, 'J']]] as const; void User.updateMany(rows, K); }
{ const rows: [Column<any, any>, any][][] = []; rows.push([[User.id, 1n], [User.name, 'J']]); void User.updateMany(rows, K); void User.createMany(rows); }
{ const rows: readonly (readonly (readonly [Column<any, any>, any])[])[] = [[[User.id, 1n]]]; void User.updateMany(rows, K); void User.createMany(rows); }
{ const rows: [Column<any, any>, unknown][][] = [[[User.id, 1n]]]; void User.updateMany(rows, K); }
{ const rows: Parameters<typeof User.createMany>[0] = [[[User.id, 1n], [User.name, 'J']]]; void User.createMany(rows); }
{ const rows: Parameters<typeof User.updateMany>[0] = [[[User.id, 1n], [User.name, 'J']]]; void User.updateMany(rows, K); }
{ const rows = []; for (const i of items) rows.push([[User.id, i.id], [User.name, i.name]] as const); void User.updateMany(rows, K); }
{ const one = (i: Plain): [Column<any, any>, any][] => [[User.id, i.id], [User.name, i.name]]; void User.updateMany(plains.map(one), K); }
{ const name = c ? 'J' : undefined; void User.createMany([[[User.name, name], [User.email, null], [User.id, 1n]]]); }
void User.createMany(items.map((i) => [[User.id, i.any], [User.name, i.any]]));
void User.createMany(recs.map((r) => [[User.id, r.id], [User.name, r.name]]));
void User.createMany([[[User.id, 1n], [User.at, new Date()], [User.day, '2026-01-01'], [User.price, '1.5'], [User.uid, 'u']]]);
void User.createMany([[[User.at, dbNow()], [User.name, dbRaw('x')], [User.at, '2026-01-01T00:00:00Z']]]);
void User.createMany([[[User.pref, { theme: 'x' }], [User.prefs, [{ theme: 'x' }]], [User.free, { a: [1] }]]]);
void User.createMany(items.map((i) => [[User.pref, i.pref], [User.prefs, [i.pref]]]));
void User.createMany([[[User.raw, Buffer.from('x')], [User.raw, [{ a: 1 }]], [User.raw, { a: 1 }], [User.raw, 1]]]);
void User.createMany([[[User.tags, ['a', 'b']], [User.nums, [1, 2]], [User.tags, []], [User.tags, null]]]);
void User.createMany([[[User.nums, [1, 2]]]]);
void User.createMany(items.map((i) => [[User.nums, i.ns], [User.tags, [i.name]]]));
void User.createMany(items.map((i) => [[User.kind, i.k], [User.name, `x${i.name}`]]));
void User.createMany([[[User.kind, 'a']]]);
void User.createMany(items.map(() => [[User.kind, 'a'], [User.name, 'x']]));
void User.createMany(items.map((i) => [[User.kind, i.on ? 'a' : 'b'], [User.on, true]]));
void User.createMany([]);
void User.createMany((['name', 'email'] as const).map((k) => [[User[k], 'x']]));
export function gen<K2 extends 'name' | 'email'>(k: K2) { void User.createMany([[[User[k], 'x']]]); }
// @ts-expect-error the types refuse the next line
void User.createMany([[[User.id, v], [User.name, 'x']]]);
// @ts-expect-error the types refuse the next line
void User.updateMany([[[User.id, v], [User.name, 'x']]], K);
// @ts-expect-error the types refuse the next line
void User.updateMany([[[User.id, 'x'], [User.name, 'x']]], K);
// @ts-expect-error the types refuse the next line
void User.updateMany([[[User.id, 1n], [User.score, 'x']]], K);
// @ts-expect-error the types refuse the next line
void User.updateMany([[[User.id, 1n], [User.score, [1]]]], K);
// @ts-expect-error the types refuse the next line
void User.updateMany([[[User.id, 1n], [User.name, ['x']]]], K);
// @ts-expect-error the types refuse the next line
void User.updateMany(items.map((i) => [[User.id, i.ids], [User.name, i.name]]), K);
// @ts-expect-error the types refuse the next line
void User.createMany(items.map((i) => [[User.id, i.ids], [User.name, i.name]]));
// @ts-expect-error the types refuse the next line
void User.updateMany(items.map((i) => [[User.id, i.ids], [User.name, i.name]] as const), K);
// @ts-expect-error the types refuse the next line
void User.updateMany(items.map((i) => [[User.id, i.name], [User.name, i.name]]), K);
// @ts-expect-error the types refuse the next line
void User.updateMany(items.map((i) => [[User.id, i.id], [User.score, i.name], [User.name, i.name]]), K);
// @ts-expect-error the types refuse the next line
void User.updateMany(items.map((i) => [[User.id, i.id], [User.name, i.on]]), K);
// @ts-expect-error the types refuse the next line
{ const rows = items.map((i) => [[User.id, i.ids], [User.name, i.name]]); void User.updateMany(rows, K); }
// @ts-expect-error the types refuse the next line
{ const rows = items.map((i) => [[User.id, i.ids], [User.name, i.name]] as const); void User.updateMany(rows, K); }
// @ts-expect-error the types refuse the next line
{ const rows = [[[User.id, v], [User.name, 'J']]]; void User.updateMany(rows, K); }
// @ts-expect-error the types refuse the next line
{ const rows = [[[User.id, v], [User.name, 'J']]] as const; void User.updateMany(rows, K); }
// @ts-expect-error the types refuse the next line
void User.createMany(items.map((i) => [[User.id, i.ids], [User.nums, i.ns]]));
// @ts-expect-error the types refuse the next line
void User.updateMany(items.map((i) => [[User.id, i.id], [User.email, c ? i.ids : SKIP]]), K);
void User.findById({ values: [[1n]] });
void User.find([[User.id, [1n, 2n]]]);
// @ts-expect-error the types refuse the next line
void User.find([[User.id, [v]]]);
// @ts-expect-error the types refuse the next line
void User.delete([[User.id, 'x']]);
// @ts-expect-error the types refuse the next line
{ const cond = [[User.id, [v]]] as const; void User.delete(cond); }
void User.createMany(items.map((i) => [[User.kind, i.on ? 'a' : 'b'], [User.name, 'x']]));
void User.createMany(items.map((i) => [[User.kind, i.on ? 'a' : 'b']]));
void User.createMany(items.map(() => [[User.kind, 'a'], [User.on, true]]));
void User.createMany(items.map((i) => [[User.id, i.id], [User.kind, 'a']]));
void User.updateMany(items.map((i) => [[User.id, i.id], [User.kind, i.on ? 'a' : 'b'], [User.name, i.name]]), K);
void User.updateMany(items.map((i) => [[User.id, i.id], [User.kind, i.on ? 'a' : 'b']] as const), K);
void User.createMany([[[User.kind, c ? 'a' : 'b'], [User.on, true]]]);
void User.create([[User.kind, c ? 'a' : 'b'], [User.on, true]]);
void User.createMany(items.map((i) => [[User.kind, i.k], [User.id, i.id]]));
void User.createMany([[[User.kind, s]]]);
void User.find([[User.kind, s]]);
void User.find(items.map((i) => [User.kind, i.on ? "a" : "b"]));
{ const rows = items.map((i) => [[User.name, x], [User.email, i.email], [User.on, i.on], [User.pref, i.pref]] as const); void User.createMany(rows); void User.createMany(rows, O); void User.updateMany(rows, K); }
{ const rows: Array<readonly [readonly [typeof User.name, string], readonly [typeof User.email, string | null], readonly [typeof User.pref, unknown]]> = []; for (const i of items) rows.push([[User.name, i.name], [User.email, i.email], [User.pref, i.unk]]); void User.createMany(rows); void User.createMany(rows, O); void User.updateMany(rows, K); }
{ const rows: Array<readonly [readonly [typeof User.name, string], readonly [typeof User.pref, Pref], readonly [typeof User.at, Date], readonly [typeof User.id, number]]> = []; void User.createMany(rows); }
// @ts-expect-error the types refuse the next line
{ const rows: Array<readonly [readonly [typeof User.id, bigint[]], readonly [typeof User.pref, unknown]]> = []; void User.createMany(rows); }
// @ts-expect-error the types refuse the next line
{ const rows = items.map((i) => [[User.id, i.ids], [User.pref, js]] as const); void User.createMany(rows); }
void User.createMany(items.map((i) => [[User.id, i.id], [User.tags, [i.name]]] as const));
void User.updateMany(items.map((i) => [[User.id, i.id], [User.tags, ['a', i.name]], [User.nums, [1, i.n]]] as const), K);
{ const rows = [[[User.id, 1n], [User.tags, ['a']], [User.tags, []]]] as const; void User.createMany(rows); }
void User.createMany(items.map((i) => [[User.id, i.id], [User.pref, { theme: i.name }], [User.prefs, [{ theme: 'x' }]], [User.free, { a: [1] }]] as const));
{ const ro: readonly string[] = ['a']; void User.createMany([[[User.id, 1n], [User.tags, ro]]]); }
// @ts-expect-error the types refuse the next line
void User.createMany(items.map((i) => [[User.id, [i.id]], [User.tags, [i.name]]] as const));
// @ts-expect-error the types refuse the next line
void User.createMany(items.map((i) => [[User.id, i.id], [User.tags, [i.n]]] as const));
// @ts-expect-error the types refuse the next line
void User.createMany(items.map((i) => [[User.id, i.id], [User.name, [i.name]]] as const));
// @ts-expect-error the types refuse the next line
void User.createMany(items.map((i) => [[User.id, i.id], [User.pref, { theme: 1 }]] as const));
void User.find([[User.tags, ['a']]] as const);
void User.update([[User.id, 1n]], [[User.tags, ['a']]] as const);
declare const x: string; declare const opt: string | undefined;
void User.createMany([[[User.id, 1n], [User.name, x], ...(c ? [] : ([[User.email, x]] as const))]]);
void User.createMany(items.map((i) => [[User.id, i.id], [User.name, i.name], ...(c ? [] : ([[User.email, i.email]] as const))]));
void User.updateMany(items.map((i) => [[User.id, i.id], ...(c ? [] : ([[User.name, x]] as const)), ...(i.on ? [] : ([[User.score, i.n]] as const))]), K);
void User.createMany(items.map((i) => [[User.id, i.id], ...(c ? [] : ([[User.tags, [i.name]]] as const))]));
void User.createMany(items.map((i) => [[User.id, i.id], [User.tags, i.name ? [i.name] : []], ...(c ? ([] as const) : ([[User.at, i.at]] as const))] as const));
{ const rows = items.map((i) => [[User.id, i.id], [User.name, i.name], ...(c ? [] : ([[User.email, i.email]] as const))] as const); void User.createMany(rows); void User.updateMany(rows, K); }
{ const rows = items.map((i) => [[User.id, i.id] as const, [User.name, i.name] as const, ...(c ? [] : ([[User.email, i.email]] as const))]); void User.createMany(rows); }
void User.create([[User.id, 1n], ...(c ? [] : ([[User.name, x]] as const))]);
void User.update([[User.id, 1n]], [[User.name, x], ...(opt === undefined ? [] : ([[User.email, opt]] as const))]);
// @ts-expect-error the types refuse the next line
void User.createMany([[[User.name, x], ...(c ? [] : ([[User.id, v]] as const))]]);
// @ts-expect-error the types refuse the next line
void User.createMany(items.map((i) => [[User.name, i.name], ...(c ? [] : ([[User.id, i.ids]] as const))]));
// @ts-expect-error the types refuse the next line
void User.createMany(items.map((i) => [[User.id, i.ids], ...(c ? [] : ([[User.name, x]] as const))]));
declare const ss: string[]; declare const ns: string | null; declare const os: string | undefined; declare const ids: bigint[]; declare const idss: bigint[][];
void User.find([[User.kind, ss]]);
void User.find([[User.kind, ns]]);
void User.find([[User.kind, os]]);
void User.findOne([[User.kind, s]]);
void User.count([[User.kind, s]]);
void User.delete([[User.kind, s]]);
void User.update([[User.kind, s]], [[User.name, 'x']]);
void User.find([User.or([[User.kind, s]], [[User.name, 'x']])]);
void User.find([[User.id, 1n], [User.kind, s], [User.on, true]]);
void User.find([[User.kind, s]] as const);
{ const cond = [[User.kind, s]] as const; void User.find(cond); }
void User.find([[[User.id, User.kind], [[1n, s]]]]);
void User.find([[[User.id, User.kind], ids.map((i) => [i, s])]]);
void User.find([[[User.id, User.kind], ids.map((i) => [i, 'a'])]]);
void User.find([[sql`${User.kind} <> ?`, s]]);
void User.find([User.inSubquery([[User.id, User.id]], [[User.kind, s]])]);
void User.find([User.exists([[User.kind, s]])]);
void User.find([[User.kind, c ? s : SKIP]]);
void User.find(items.map((i) => [User.kind, i.name]));
void User.find([[User.kind, [s]]]);
// @ts-expect-error the types refuse the next line
void User.find([[User.kind, [[s]]]]);
// @ts-expect-error the types refuse the next line
void User.find([[User.kind, idss]]);
// @ts-expect-error the types refuse the next line
void User.find([[User.id, s]]);
// @ts-expect-error the types refuse the next line
void User.find([[User.id, ss]]);
// @ts-expect-error the types refuse the next line
void User.find([[User.on, s]]);
// @ts-expect-error the types refuse the next line
void User.find([[[User.id, User.kind], [[s, 'a']]]]);
{ const w = new Conditions<UserModel>(); w.add(User.kind, s); }
{ const w = new Values<UserModel>(); w.add(User.kind, s); }
{ const w = new Conditions<UserModel>(); w.addSql(sql`${User.kind} <> ?`, s); }
// @ts-expect-error the types refuse the next line
{ const w = new Conditions<UserModel>(); w.add(User.id, s); }
// @ts-expect-error the types refuse the next line
{ const w = new Values<UserModel>(); w.add(User.id, s); }
declare const where: CondsOf<typeof User>; declare const deleted: boolean;
{ const conds: CondsOf<typeof User> = []; void conds; }
{ const conds: CondsOf<typeof User> = [[User.on, false]]; void User.find([...conds, [User.kind, 'a']]); }
void where.length;
{ const conds = [[User.on, false]] as const; const more: CondsOf<typeof User> = [...conds]; void more; }
declare const bn: string | undefined;
{ const updates = []; if (bn !== undefined) updates.push([User.name, bn] as const); void User.update([[User.id, 1n]], updates); }
{ const conds = []; if (bn !== undefined) conds.push([User.kind, bn] as const); void User.find(conds); }

// Columns of number literals, of a JSON document with a string literal, and of an array of string literals
type Doc = { k: 'x' | 'y'; n?: number };
@model('widened')
class WidenedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.float() num?: 1 | 2;
  @column.json<Doc>() doc?: Doc;
  @column.stringArray() ks?: ('a' | 'b')[];
}
const Z = WidenedModel as typeof WidenedModel & ColumnsOf<WidenedModel>;
declare const its: { id: bigint }[]; declare const count: number; const loose = { k: 'x' };
void Z.createMany(its.map(() => [[Z.id, 1n], [Z.num, 1]]));
void Z.find([[Z.num, count]]);
void Z.find([[Z.num, [1, 2].filter(Boolean)]]);
void Z.createMany(its.map((i) => [[Z.id, i.id], [Z.doc, { k: 'x' }]]));
void Z.updateMany(its.map((i) => [[Z.id, i.id], [Z.doc, { k: 'x' }]]), { keyColumns: Z.id });
void Z.createMany([[[Z.id, 1n], [Z.doc, loose]]]);
void Z.createMany(its.map((i) => [[Z.id, i.id], [Z.ks, ['a']]]));
void new Conditions<WidenedModel>().add(Z.num, count);
void new Values<WidenedModel>().add(Z.num, count);
void new Values<WidenedModel>().add(Z.doc, loose);
// @ts-expect-error the types refuse the next line
void new Values<WidenedModel>().add(Z.num, 3);
// @ts-expect-error the types refuse the next line
void Z.find([[Z.num, 'a']]);
// @ts-expect-error the types refuse the next line
void Z.createMany([[[Z.id, [1n]]]]);
// @ts-expect-error the types refuse the next line
void Z.createMany([[[Z.id, 1n], [Z.doc, { k: 1 }]]]);
// @ts-expect-error the types refuse the next line
void Z.createMany([[[Z.id, 1n], [Z.ks, [1]]]]);
// @ts-expect-error the types refuse the next line
void Z.find([[Z.id, [[1n]]]]);

// The type of the conditions of a model is a list: a function of the caller takes it, adds to it, and takes its elements
function withOn(conditions: CondsOf<typeof User>) { return User.find([...conditions, [User.on, true]]); }
void withOn([[User.id, 1n]]);
const element: CondsOf<typeof User>[number] = [User.kind, 'a'];
const collected: CondsOf<typeof User>[number][] = [];
collected.push(element);
void User.find(collected);
void User.find([...collected, [User.id, 1n]]);
void collected.length;
