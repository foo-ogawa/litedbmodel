/**
 * 関連のキーの場面。1 つの組（親の表・子の表・行・付く相手）を 1 行で書き、宣言・DDL・手順を同じ行から作る。
 *
 * どの組も、一覧の側（`children`）と、1 件だけの側（`first`。並びの最初）の両方で読む。
 */
import type { Column } from '../../src/Column';
import { column, hasMany, hasOne, model } from '../../src/decorators';
import type { Endpoint, ModelClassLike } from '../../src/scp/index';
import { call, fails, rows, type Case, type Dialect, type Except, type Value } from './model';

type Family = () => PropertyDecorator;
interface Kind { readonly ddl: string; readonly declared: string; readonly family: Family }
const kind = (ddl: string, declared: string, family: () => unknown): Kind => ({ ddl, declared, family: family as Family });
const int = (ddl: string): Kind => kind(ddl, ddl, () => column.bigint());
const dec = (ddl: string, declared = 'NUMERIC'): Kind => kind(ddl, declared, () => column.decimal());

/** キーの列の型。`n` の後の数は、小数点の後の桁数（`nx` は、値の桁数のまま持つ）。 */
const KINDS: Readonly<Record<Dialect, Readonly<Record<string, Kind>>>> = {
  sqlite: { ts: kind('TIMESTAMP', 'TIMESTAMP', () => column.datetime()), i4: int('INTEGER'), i8: int('BIGINT'), f8: kind('REAL', 'REAL', () => column.number()), nx: dec('NUMERIC'), tx: kind('TEXT', 'TEXT', () => column.text()), bo: kind('BOOLEAN', 'BOOLEAN', () => column.boolean()) },
  postgres: { ts: kind('TIMESTAMP', 'TIMESTAMP', () => column.datetime()), i4: int('INTEGER'), i8: int('BIGINT'), f8: kind('DOUBLE PRECISION', 'DOUBLE', () => column.number()), nx: dec('NUMERIC'), n2: dec('NUMERIC(12,2)'), n4: dec('NUMERIC(14,4)'), ch: kind('CHAR(3)', 'CHAR', () => column.text()), tx: kind('TEXT', 'TEXT', () => column.text()), bo: kind('BOOLEAN', 'BOOLEAN', () => column.boolean()) },
  mysql: {
    i4: int('INT'), i8: int('BIGINT'), f8: kind('DOUBLE', 'DOUBLE', () => column.number()), n0: dec('DECIMAL(12,0)', 'DECIMAL'), n1: dec('DECIMAL(12,1)', 'DECIMAL'), n2: dec('DECIMAL(12,2)', 'DECIMAL'), n4: dec('DECIMAL(14,4)', 'DECIMAL'),
    tx: kind('VARCHAR(40)', 'VARCHAR', () => column.text()), bo: kind('BOOLEAN', 'BOOLEAN', () => column.boolean()), d3: kind('DATETIME(3)', 'DATETIME', () => column.datetime()), d6: kind('DATETIME(6)', 'DATETIME', () => column.datetime()), ts: kind('DATETIME(6)', 'DATETIME', () => column.datetime()),
  },
};

type Key = readonly Value[];
interface Link {
  readonly id: string;
  readonly name: string;
  readonly on?: readonly Dialect[];
  /** 子を引く文が、キーを文字列の列と比べられない組。子は付かないか、失敗する。 */
  readonly except?: Except;
  readonly detail: string;
  readonly parent: readonly string[];
  readonly child: readonly string[];
  /** 親と子のキー。主キーは、上から 1、2、3…。 */
  readonly parents: readonly Key[];
  readonly children: readonly Key[];
  /** 親ごとの、付く子の主キー。 */
  readonly joined: readonly (readonly number[])[];
  readonly hardLimit?: number;
  /** 上限を超えて断られる時の、子の行数。 */
  readonly exceeds?: number;
}
const one = (...v: Value[]): Key[] => v.map((x) => [x]);
const TYPES = '型の違うキー';
const SAME = '同じ型のキー';
const NULLS = 'NULL のキー';
const CAP = '関連の上限';
const NUMBERS: readonly Dialect[] = ['sqlite', 'mysql'];
/** 文字列でないキーを、文字列の列と比べる時。SQLite は数と文字列を等しいとせず、Go の PostgreSQL は数や真偽の一覧を文字列の配列として渡せない。 */
const AS_TEXT = '文字列でないキーを、文字列の列と比べられない';

const LINKS: readonly Link[] = [
  // ── 型の違うキー ──
  { id: '整数の親と文字列の子', name: 'i4_tx', on: ['postgres', 'mysql'], except: { 'go/postgres': AS_TEXT }, detail: TYPES, parent: ['i4'], child: ['tx'], parents: one(1n, 2n, 3n), children: one('1', '01', '2'), joined: [[1], [3], []] },
  { id: '文字列の親と整数の子', name: 'tx_i4', detail: TYPES, parent: ['tx'], child: ['i4'], parents: one('1', '01', '2'), children: one(1n, 2n, 3n), joined: [[1], [], [2]] },
  { id: '整数の親と小数の子', name: 'i4_f8', detail: TYPES, parent: ['i4'], child: ['f8'], parents: one(1n, 2n, 3n), children: one(1, 1.5, 2), joined: [[1], [3], []] },
  { id: '小数の親と整数の子', name: 'f8_i4', detail: TYPES, parent: ['f8'], child: ['i4'], parents: one(1, 2, 4), children: one(1n, 2n, 3n), joined: [[1], [2], []] },
  { id: '小数の親と文字列の子', name: 'f8_tx', on: ['postgres', 'mysql'], except: { 'go/postgres': AS_TEXT, 'py/mysql': AS_TEXT }, detail: TYPES, parent: ['f8'], child: ['tx'], parents: one(1.5, 2, 1234.5678, 0.25), children: one('1.5', '1.50', '2', '2.0', '1234.5678'), joined: [[1], [3], [5], []] },
  { id: '文字列の親と小数の子', name: 'tx_f8', detail: TYPES, parent: ['tx'], child: ['f8'], parents: one('1.5', '1.50', '2', '2.0', '1234.5678'), children: one(1.5, 2, 1234.5678, 0.25), joined: [[1], [], [2], [], [3]] },
  { id: '整数の親と NUMERIC の子', name: 'i4_nx', on: ['postgres'], detail: TYPES, parent: ['i4'], child: ['nx'], parents: one(1n, 2n), children: one('1', '1.00', '2.5'), joined: [[1], []] },
  { id: 'NUMERIC の親と整数の子', name: 'nx_i4', on: ['postgres'], detail: TYPES, parent: ['nx'], child: ['i4'], parents: one('1', '2', '4'), children: one(1n, 2n, 3n), joined: [[1], [2], []] },
  { id: '小数の親と NUMERIC の子', name: 'f8_nx', on: ['postgres'], detail: TYPES, parent: ['f8'], child: ['nx'], parents: one(1.5, 2), children: one('1.5', '1.50', '2'), joined: [[1], [3]] },
  { id: 'NUMERIC の親と小数の子', name: 'nx_f8', on: ['postgres'], detail: TYPES, parent: ['nx'], child: ['f8'], parents: one('1.5', '1.50', '2'), children: one(1.5, 2), joined: [[1], [], [2]] },
  { id: '整数の親と NUMERIC の子', name: 'i4_nx', on: ['sqlite'], detail: TYPES, parent: ['i4'], child: ['nx'], parents: one(1n, 2n), children: one('1', '2.5'), joined: [[1], []] },
  { id: 'NUMERIC の親と整数の子', name: 'nx_i4', on: ['sqlite'], detail: TYPES, parent: ['nx'], child: ['i4'], parents: one('1', '2.5', '2'), children: one(1n, 2n), joined: [[1], [], [2]] },
  { id: '小数の親と NUMERIC の子', name: 'f8_nx', on: ['sqlite'], detail: TYPES, parent: ['f8'], child: ['nx'], parents: one(1.5, 2), children: one('1.5', '2'), joined: [[1], [2]] },
  { id: 'NUMERIC の親と小数の子', name: 'nx_f8', on: ['sqlite'], detail: TYPES, parent: ['nx'], child: ['f8'], parents: one('1.5', '2', '3'), children: one(1.5, 2), joined: [[1], [2], []] },
  { id: '整数の親と DECIMAL(12,0) の子', name: 'i4_n0', on: ['mysql'], detail: TYPES, parent: ['i4'], child: ['n0'], parents: one(1n, 2n), children: one('1', '3'), joined: [[1], []] },
  { id: 'DECIMAL(12,0) の親と整数の子', name: 'n0_i4', on: ['mysql'], detail: TYPES, parent: ['n0'], child: ['i4'], parents: one('1', '2'), children: one(1n, 3n), joined: [[1], []] },
  { id: '小数の親と DECIMAL(12,1) の子', name: 'f8_n1', on: ['mysql'], detail: TYPES, parent: ['f8'], child: ['n1'], parents: one(1.5, 2), children: one('1.5', '2.0'), joined: [[1], []] },
  { id: 'DECIMAL(12,1) の親と小数の子', name: 'n1_f8', on: ['mysql'], detail: TYPES, parent: ['n1'], child: ['f8'], parents: one('1.5', '2.0'), children: one(1.5, 2), joined: [[1], []] },
  { id: '整数の親と、2 桁の小数を持つ子', name: 'i4_n2', on: ['postgres', 'mysql'], detail: TYPES, parent: ['i4'], child: ['n2'], parents: one(1n), children: one('1.00'), joined: [[]] },
  { id: '真偽の親と整数の子', name: 'bo_i4', on: NUMBERS, detail: TYPES, parent: ['bo'], child: ['i4'], parents: one(true, false), children: one(1n, 0n, 2n), joined: [[1], [2]] },
  { id: '整数の親と真偽の子', name: 'i4_bo', on: NUMBERS, detail: TYPES, parent: ['i4'], child: ['bo'], parents: one(1n, 0n, 2n), children: one(true, false), joined: [[1], [2], []] },
  { id: '真偽の親と小数の子', name: 'bo_f8', on: NUMBERS, detail: TYPES, parent: ['bo'], child: ['f8'], parents: one(true, false), children: one(1, 0, 0.5), joined: [[1], [2]] },
  { id: '小数の親と真偽の子', name: 'f8_bo', on: NUMBERS, detail: TYPES, parent: ['f8'], child: ['bo'], parents: one(1, 0), children: one(true, false), joined: [[1], [2]] },
  { id: '文字列の親と真偽の子', name: 'tx_bo', on: NUMBERS, detail: TYPES, parent: ['tx'], child: ['bo'], parents: one('1', '0'), children: one(true, false), joined: [[1], [2]] },
  { id: '真偽の親と文字列の子', name: 'bo_tx', on: ['postgres'], except: { 'go/postgres': AS_TEXT, 'php/postgres': AS_TEXT }, detail: TYPES, parent: ['bo'], child: ['tx'], parents: one(true, false), children: one('true', 'false', 't', '1'), joined: [[1], [2]] },
  { id: '文字列の親と真偽の子', name: 'tx_bo', on: ['postgres'], detail: TYPES, parent: ['tx'], child: ['bo'], parents: one('true', 'false', 't'), children: one(true, false), joined: [[1], [2], []] },
  { id: '2 列のキーの片方だけ型が違う', name: 'pair_types', detail: TYPES, parent: ['i4', 'tx'], child: ['i4', 'i8'], parents: [[1n, '1'], [1n, '2'], [2n, '02']], children: [[1n, 2n], [1n, 1n], [2n, 2n]], joined: [[2], [1], []] },
  { id: '2 列のキーの片方だけ型が違う（整数の親と文字列の子）', name: 'pair_i4_tx', on: ['postgres', 'mysql'], detail: TYPES, parent: ['i4', 'i4'], child: ['i4', 'tx'], parents: [[1n, 1n], [1n, 2n], [2n, 2n]], children: [[1n, '2'], [1n, '1'], [2n, '02']], joined: [[2], [1], []] },
  { id: '2 列のキーの片方だけ型が違う（真偽の親と文字列の子）', name: 'pair_bo_tx', on: ['postgres'], detail: TYPES, parent: ['i4', 'bo'], child: ['i4', 'tx'], parents: [[1n, true], [1n, false], [2n, true]], children: [[1n, 'false'], [1n, 'true']], joined: [[2], [1], []] },
  // ── 同じ型のキー ──
  { id: '幅の違う整数（BIGINT の親）', name: 'i8_i4', detail: SAME, parent: ['i8'], child: ['i4'], parents: one(1n, 2n), children: one(1n, 3n), joined: [[1], []] },
  { id: '幅の違う整数（BIGINT の子）', name: 'i4_i8', detail: SAME, parent: ['i4'], child: ['i8'], parents: one(1n, 2n), children: one(1n, 2n ** 53n + 1n), joined: [[1], []] },
  { id: '小数', name: 'f8', detail: SAME, parent: ['f8'], child: ['f8'], parents: one(1.5, 2, 0, 1234.5678), children: one(2, 1.5, 0, 0.1), joined: [[2], [1], [3], []] },
  { id: '0.0 と -0.0', name: 'zero', on: ['postgres', 'mysql'], detail: SAME, parent: ['f8'], child: ['f8'], parents: one(0, -0), children: one(-0, 0), joined: [[1, 2], [1, 2]] },
  { id: '桁数の違う DECIMAL', name: 'n2_n4', on: ['postgres', 'mysql'], detail: SAME, parent: ['n2'], child: ['n4'], parents: one('1.50'), children: one('1.5000'), joined: [[]] },
  { id: 'NUMERIC', name: 'nx', on: ['postgres'], detail: SAME, parent: ['nx'], child: ['nx'], parents: one('1.5', '1.50', '2'), children: one('1.50', '1.5', '3'), joined: [[2], [1], []] },
  { id: 'NUMERIC', name: 'nx', on: ['sqlite'], detail: SAME, parent: ['nx'], child: ['nx'], parents: one('1.5', '2', '4'), children: one('2', '1.5', '3'), joined: [[2], [1], []] },
  { id: '真偽', name: 'bo', detail: SAME, parent: ['bo'], child: ['bo'], parents: one(true, false), children: one(false, true, false), joined: [[2], [1, 3]] },
  { id: '大文字・小文字と、末尾の空白の違い', name: 'case', on: ['mysql'], detail: SAME, parent: ['tx'], child: ['tx'], parents: one('A', 'a', 'b '), children: one('a', 'A', 'b'), joined: [[2], [1], []] },
  { id: '小数の秒の桁数の違う DATETIME', name: 'd3_d6', on: ['mysql'], detail: SAME, parent: ['d3'], child: ['d6'], parents: one('2026-06-01 04:30:00.000'), children: one('2026-06-01 04:30:00.000000'), joined: [[]] },
  { id: '文字列の 2 列のキー', name: 'texts', detail: SAME, parent: ['tx', 'tx'], child: ['tx', 'tx'], parents: [['a', 'b c'], ['a b', 'c'], ['a', 'c']], children: [['a b', 'c'], ['a', 'b c']], joined: [[2], [1], []] },
  { id: '3 列のキー', name: 'three', detail: SAME, parent: ['i4', 'i4', 'i4'], child: ['i4', 'i4', 'i4'], parents: [[1n, 2n, 3n], [1n, 2n, 4n], [3n, 2n, 1n]], children: [[3n, 2n, 1n], [1n, 2n, 3n]], joined: [[2], [], [1]] },
  { id: '整数と小数の 2 列のキー', name: 'pair_f8', detail: SAME, parent: ['i4', 'f8'], child: ['i4', 'f8'], parents: [[1n, 1.5], [1n, 0.1], [2n, 1.5]], children: [[1n, 0.1], [2n, 1.5], [2n, 0.1]], joined: [[], [1], [2]] },
  { id: '整数と NUMERIC の 2 列のキー', name: 'pair_nx', on: ['postgres', 'sqlite'], detail: SAME, parent: ['i4', 'nx'], child: ['i4', 'nx'], parents: [[1n, '1.5'], [1n, '2.25'], [2n, '1.5']], children: [[1n, '2.25'], [2n, '1.5'], [2n, '2.25']], joined: [[], [1], [2]] },
  { id: '整数と DECIMAL の 2 列のキー', name: 'pair_n2', on: ['postgres', 'mysql'], detail: SAME, parent: ['i4', 'n2'], child: ['i4', 'n2'], parents: [[1n, '1.50'], [1n, '2.25'], [2n, '1.50']], children: [[1n, '2.25'], [2n, '1.50'], [2n, '2.25']], joined: [[], [1], [2]] },
  { id: '日時と文字列の 2 列のキー', name: 'pair_ts', detail: SAME, parent: ['ts', 'tx'], child: ['ts', 'tx'], parents: [['2026-06-01 04:30:00.123456', 'a'], ['2026-06-01 04:30:00.123456', 'b'], ['2026-06-02 04:30:00.123456', 'a']], children: [['2026-06-01 04:30:00.123456', 'b'], ['2026-06-02 04:30:00.123456', 'a']], joined: [[], [1], [2]] },
  { id: '末尾の空白を持つ CHAR', name: 'ch', on: ['postgres'], detail: SAME, parent: ['ch'], child: ['ch'], parents: one('ab ', 'abc', 'xy '), children: one('ab ', 'abc', 'ab '), joined: [[1, 3], [2], []] },
  { id: '末尾の空白を持つ CHAR の親と文字列の子', name: 'ch_tx', on: ['postgres'], detail: SAME, parent: ['ch'], child: ['tx'], parents: one('ab ', 'abc'), children: one('ab', 'ab ', 'abc'), joined: [[2], [3]] },
  { id: '文字列の親と末尾の空白を持つ CHAR の子', name: 'tx_ch', on: ['postgres'], detail: SAME, parent: ['tx'], child: ['ch'], parents: one('ab', 'ab ', 'abc'), children: one('ab ', 'abc'), joined: [[], [1], [2]] },
  { id: '整数と CHAR の 2 列のキー', name: 'pair_ch', on: ['postgres'], detail: SAME, parent: ['i4', 'ch'], child: ['i4', 'ch'], parents: [[1n, 'ab '], [1n, 'abc'], [2n, 'ab ']], children: [[2n, 'ab '], [1n, 'ab '], [1n, 'xyz']], joined: [[2], [], [1]] },
  // ── NULL のキー ──
  { id: 'NULL の親と NULL の子', name: 'null_one', detail: NULLS, parent: ['i4'], child: ['i4'], parents: one(null, 1n), children: one(null, 1n), joined: [[], [2]] },
  { id: '2 列のキーの片方だけ NULL', name: 'null_part', detail: NULLS, parent: ['i4', 'i4'], child: ['i4', 'i4'], parents: [[1n, null], [null, 2n], [1n, 2n]], children: [[1n, null], [1n, 2n]], joined: [[], [], [2]] },
  { id: '全部の親のキーが NULL', name: 'null_all', detail: NULLS, parent: ['i4'], child: ['i4'], parents: one(null, null), children: one(1n), joined: [[], []] },
  // ── 上限 ──
  { id: '上限ちょうど', name: 'cap_at', detail: CAP, parent: ['i4'], child: ['i4'], parents: one(1n, 2n), children: one(1n, 2n), joined: [[1], [2]], hardLimit: 2 },
  { id: '上限を 1 件超える', name: 'cap_over', detail: CAP, parent: ['i4'], child: ['i4'], parents: one(1n, 2n), children: one(1n, 2n, 2n), joined: [], hardLimit: 2, exceeds: 3 },
  { id: '付かない子も数える', name: 'cap_loose', detail: CAP, parent: ['tx'], child: ['i4'], parents: one('01', '2'), children: one(1n, 1n, 2n), joined: [], hardLimit: 2, exceeds: 3 },
];
const on = (d: Dialect): readonly Link[] => LINKS.filter((l) => l.on === undefined || l.on.includes(d));

/** 列の名前は、型と位置で決まる（宣言の型は、列の名前で引くため）。 */
const columnsOf = (kinds: readonly string[]): string[] => kinds.map((k, i) => `${k}_${i + 1}`);
const parentName = (l: Link): string => `MxLinkParent_${l.name}`;

function linkModels(d: Dialect, l: Link): { parent: ModelClassLike; child: ModelClassLike } {
  class Child {}
  class Parent {}
  Object.defineProperty(Child, 'name', { value: `MxLinkChild_${l.name}` });
  Object.defineProperty(Parent, 'name', { value: parentName(l) });
  const sides = [[Child, l.child], [Parent, l.parent]] as const;
  for (const [c, kinds] of sides) {
    column.number({ primaryKey: true })(c.prototype, 'id');
    columnsOf(kinds).forEach((name, i) => KINDS[d][kinds[i]].family()(c.prototype, name));
  }
  const col = (c: unknown, k: string): Column<unknown, unknown> => (c as Record<string, Column<unknown, unknown>>)[k];
  const keys = () => {
    const pairs = columnsOf(l.parent).map((name, i) => [col(Parent, name), col(Child, columnsOf(l.child)[i])]);
    return pairs.length === 1 ? pairs[0] : pairs;
  };
  const order = () => col(Child, 'id').asc();
  hasMany(keys as never, { order, ...(l.hardLimit === undefined ? {} : { hardLimit: l.hardLimit }) } as never)(Parent.prototype, 'children');
  hasOne(keys as never, { order } as never)(Parent.prototype, 'first');
  model(`confm_lc_${l.name}`)(Child as never);
  model(`confm_lp_${l.name}`)(Parent as never);
  return { parent: Parent as unknown as ModelClassLike, child: Child as unknown as ModelClassLike };
}

/** 宣言: 入口・モデル・列の型。 */
export function linkDeclarations(d: Dialect): { endpoints: Record<string, Endpoint>; models: Record<string, ModelClassLike>; columnTypes: Record<string, string> } {
  const made = { endpoints: {} as Record<string, Endpoint>, models: {} as Record<string, ModelClassLike>, columnTypes: {} as Record<string, string> };
  for (const l of on(d)) {
    const { parent, child } = linkModels(d, l);
    made.models[parentName(l)] = parent;
    made.models[`MxLinkChild_${l.name}`] = child;
    made.endpoints[`link_${l.name}`] = { kind: 'read', model: parent, order: 'id ASC', with: ['children', 'first'] };
    for (const kinds of [l.parent, l.child]) columnsOf(kinds).forEach((name, i) => { made.columnTypes[name] = KINDS[d][kinds[i]].declared; });
  }
  return made;
}

export const linkTables = (d: Dialect): string[] => on(d).flatMap((l) => [`confm_lc_${l.name}`, `confm_lp_${l.name}`]);

const literal = (v: Value): string => (v === null ? 'NULL' : typeof v === 'boolean' ? String(v).toUpperCase() : typeof v === 'bigint' ? String(v) : `'${Object.is(v, -0) ? '-0.0' : v}'`);
export const linkDdl = (d: Dialect): string[] => on(d).flatMap((l) => ([['lp', l.parent, l.parents], ['lc', l.child, l.children]] as const).flatMap(([side, kinds, keys]) => [
  `CREATE TABLE confm_${side}_${l.name} (id INT PRIMARY KEY, ${columnsOf(kinds).map((name, i) => `${name} ${KINDS[d][kinds[i]].ddl}`).join(', ')})`,
  `INSERT INTO confm_${side}_${l.name} (id, ${columnsOf(kinds).join(', ')}) VALUES ${keys.map((key, i) => `(${[String(i + 1), ...key.map(literal)].join(', ')})`).join(', ')}`,
]));

const rowOf = (kinds: readonly string[], key: Key, i: number): Record<string, Value> => ({ id: BigInt(i + 1), ...Object.fromEntries(columnsOf(kinds).map((name, k) => [name, key[k]])) });
/** 表の手順。 */
export const LINK_CASES: readonly Case[] = LINKS.map((l): Case => ({
  id: `キー: ${l.id}`, item: 1, detail: l.detail, ...(l.on === undefined ? {} : { on: l.on }), ...(l.except === undefined ? {} : { except: l.except }),
  steps: () => [call(`link_${l.name}`, {}, l.exceeds !== undefined
    ? fails({ message: `relation 'children' on confm_lc_${l.name} returned ${l.exceeds} records, but limit is ${l.hardLimit}` })
    : rows(...l.parents.map((key, i) => {
      const children = l.joined[i].map((n) => rowOf(l.child, l.children[n - 1], n - 1));
      return { ...rowOf(l.parent, key, i), children, first: children[0] ?? null };
    })))],
}));
