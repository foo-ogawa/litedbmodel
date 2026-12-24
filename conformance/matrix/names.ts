/**
 * 利用者の付けた名前の場面。表・関連・列・引数に、生成したコードが中で使う名前を付けても、結果は変わらない。
 *
 * 表の名前は、view の別名で付ける（同じ名前の表を DB に作らない）。
 */
import type { Column } from '../../src/Column';
import { column, hasMany, model } from '../../src/decorators';
import type { Endpoint, ModelClassLike } from '../../src/scp/index';
import { anyOrder, call, one, rows, selects, type Case, type Dialect, type Input, type Value } from './model';

const NAMES = ['children', 'child', 'rows', 'row', 'item', 'first', 'entry', 'found', 'owner', 'prior', 'rt', 'err', 'pos', 'list', 'result', 'len'] as const;
/** 引数の名前。後の 3 つは、表と関連の名前から作る名前と同じ物。 */
const PARAMS = [...NAMES, 'constructor', 'sync', 'ctx', 'bc_0', 'value0', 'mismatch', 'append', 'str', 'int', 'params', 'confm_itemsKeys', 'confm_itemsByKey', 'subKeys'] as const;
/** MySQL の予約語。引用符を付けない別名と列の名前には書けない。 */
const RESERVED: readonly string[] = ['rows', 'row'];
const inSql = (d: Dialect): readonly string[] => [...NAMES, 'constructor'].filter((n) => d !== 'mysql' || !RESERVED.includes(n));
/** 列の名前。`constructor` は、列の名前には使えない（生成の時に断る）。 */
const columnNames = (d: Dialect): readonly string[] => inSql(d).filter((n) => n !== 'constructor');

type Declared = { readonly prototype: object };
type Columns = Record<string, Column<unknown, unknown>>;
const number = (c: Declared, name: string, primaryKey?: true): void => (column.number(primaryKey === undefined ? {} : { primaryKey }) as PropertyDecorator)(c.prototype, name);
const text = (c: Declared, name: string): void => (column.text() as PropertyDecorator)(c.prototype, name);
const relate = (from: Declared, name: string, key: string, to: Declared, foreign: string): void =>
  hasMany((() => [(from as unknown as Columns)[key], (to as unknown as Columns)[foreign]]) as never, { order: () => (to as unknown as Columns).id.asc() } as never)(from.prototype, name);
const declare = (c: Declared, name: string, table: string): ModelClassLike => {
  model(table)(Object.defineProperty(c, 'name', { value: name }) as never);
  return c as unknown as ModelClassLike;
};

/** 部品・子・孫と、孫の持ち主。3 段の関連の名前は、どれも `relation`。 */
function tree(relation: string): readonly ModelClassLike[] {
  class Item {}
  class Part {}
  class Tag {}
  class Holder {}
  for (const c of [Item, Part, Tag, Holder]) number(c, 'id', true);
  text(Item, 'name');
  number(Part, 'item_id');
  number(Tag, 'part_id');
  text(Holder, 'label');
  relate(Item, relation, 'id', Part, 'item_id');
  relate(Part, relation, 'id', Tag, 'part_id');
  relate(Tag, relation, 'part_id', Holder, 'id');
  return [declare(Item, `MxItem_${relation}`, 'confm_items'), declare(Part, `MxPart_${relation}`, 'confm_parts'), declare(Tag, `MxTag_${relation}`, 'confm_tags'), declare(Holder, `MxHolder_${relation}`, 'confm_parts')];
}
const deep = (relation: string) => [{ name: relation, with: [{ name: relation, with: [relation] }] }];
/** `tree` を読んだ結果。 */
const trees = (relation: string): readonly Value[] => {
  const tag = (id: bigint, part: bigint): Value => ({ id, part_id: part, [relation]: [{ id: part, label: `p${part}` }] });
  const part = (id: bigint, item: bigint, ...tags: Value[]): Value => ({ id, item_id: item, [relation]: tags });
  return [
    { id: 1n, name: 'one', [relation]: [part(11n, 1n, tag(111n, 11n)), part(12n, 1n)] }, { id: 2n, name: 'two', [relation]: [part(21n, 2n, tag(211n, 21n))] }, { id: 3n, name: 'three', [relation]: [] },
  ];
};

/** 列の名前。値は、どの列も同じ。関連も、その名前の列でつなぐ。 */
function columnModels(d: Dialect): readonly ModelClassLike[] {
  class Child {}
  class Parent {}
  for (const c of [Child, Parent]) {
    number(c, 'id', true);
    for (const n of columnNames(d)) number(c, n);
  }
  for (const n of columnNames(d)) relate(Parent, `by_${n}`, n, Child, n);
  return [declare(Parent, 'MxNamesParent', 'confm_names_p'), declare(Child, 'MxNamesChild', 'confm_names_c')];
}
const PARENTS = [1n, 2n];
const CHILDREN = [1n, 1n, 2n];
export const NAME_TABLES = ['confm_names_c', 'confm_names_p'] as const;
export const nameDdl = (d: Dialect): string[] => ([['confm_names_p', PARENTS], ['confm_names_c', CHILDREN]] as const).flatMap(([table, keys]) => [
  `CREATE TABLE ${table} (id INT PRIMARY KEY, ${columnNames(d).map((n) => `${n} INT`).join(', ')})`,
  `INSERT INTO ${table} (id, ${columnNames(d).join(', ')}) VALUES ${keys.map((k, i) => `(${[BigInt(i + 1), ...columnNames(d).map(() => k)].join(', ')})`).join(', ')}`,
]);

/** 宣言: 入口とモデル。 */
export function nameDeclarations(d: Dialect): { endpoints: Record<string, Endpoint>; models: Record<string, ModelClassLike> } {
  const endpoints: Record<string, Endpoint> = {};
  const base = tree('sub');
  const [Item] = base;
  const columns = columnModels(d);
  const all = [...base, ...columns];
  for (const n of inSql(d)) {
    const view = { query: 'SELECT id, name FROM confm_items', alias: n };
    endpoints[`table_${n}`] = { kind: 'read', model: Item, view, order: 'id ASC', with: deep('sub') };
    endpoints[`tableFirst_${n}`] = { kind: 'read', model: Item, view, order: 'id ASC', limit: 1, with: deep('sub') };
    if (columnNames(d).includes(n)) endpoints[`column_${n}`] = { kind: 'read', model: columns[0], select: ['id', n], order: 'id ASC', with: [`by_${n}`] };
  }
  for (const n of NAMES) {
    const named = tree(n);
    all.push(...named);
    endpoints[`relation_${n}`] = { kind: 'read', model: named[0], order: 'id ASC', with: deep(n) };
    endpoints[`relationById_${n}`] = { kind: 'read', model: named[0], where: [{ column: 'id', op: 'eq', param: 'id' }], with: deep(n) };
  }
  for (const n of PARAMS) {
    endpoints[`paramEq_${n}`] = { kind: 'read', model: Item, where: [{ column: 'id', op: 'eq', param: n }], with: deep('sub') };
    endpoints[`paramIn_${n}`] = { kind: 'read', model: Item, where: [{ kind: 'in', column: 'id', param: n }], order: 'id ASC', with: deep('sub') };
    endpoints[`paramMaybe_${n}`] = { kind: 'read', model: Item, where: [{ column: 'id', op: 'eq', param: n, optional: true }], order: 'id ASC' };
    endpoints[`paramRows_${n}`] = { kind: 'updateMany', model: Item, keyColumns: ['id'], columns: ['name'], param: n, returning: ['id', 'name'] };
  }
  return { endpoints, models: Object.fromEntries(all.map((m) => [(m as unknown as { name: string }).name, m])) };
}

const DETAIL = '生成したコードの中の名前';
const T = trees('sub');
const flat = [1n, 2n, 3n].map((id, i) => ({ id, name: ['one', 'two', 'three'][i] }));
const batchOf = (d: Dialect, param: string): Input => {
  const changed = [{ id: 1n, name: 'uno' }, { id: 2n, name: 'dos' }];
  return d === 'postgres' ? { [`${param}_id`]: changed.map((r) => r.id), [`${param}_name`]: changed.map((r) => r.name) } : { [param]: changed };
};
export const NAME_CASES: readonly Case[] = [
  { id: '表の名前', item: 1, detail: DETAIL, steps: (d) => inSql(d).flatMap((n) => [selects(4, [call(`table_${n}`, {}, rows(...T))], 'WITH'), selects(4, [call(`tableFirst_${n}`, {}, one(T[0]))], 'WITH')]) },
  { id: '関連の名前（3 段とも同じ）', item: 1, detail: DETAIL, steps: () => NAMES.flatMap((n) => [selects(4, [call(`relation_${n}`, {}, rows(...trees(n)))]), selects(4, [call(`relationById_${n}`, { id: 1n }, one(trees(n)[0]))])]) },
  { id: '列の名前', item: 1, detail: DETAIL, steps: (d) => columnNames(d).map((n) => selects(2, [call(`column_${n}`, {}, rows(...PARENTS.map((k) => ({
    id: k, [n]: k, [`by_${n}`]: CHILDREN.flatMap((c, i) => (c === k ? [{ id: BigInt(i + 1), ...Object.fromEntries(columnNames(d).map((m) => [m, c])) }] : [])),
  }))))])) },
  { id: '引数の名前', item: 1, detail: DETAIL, steps: (d) => PARAMS.flatMap((n) => [
    selects(4, [call(`paramEq_${n}`, { [n]: 1n }, one(T[0]))]), selects(4, [call(`paramIn_${n}`, { [n]: [3n, 1n] }, rows(T[0], T[2]))]), call(`paramMaybe_${n}`, { [n]: 2n }, rows(flat[1])), call(`paramMaybe_${n}`, { [n]: null }, rows(...flat)),
  ]).concat(PARAMS.map((n) => call(`paramRows_${n}`, batchOf(d, n), anyOrder({ id: 1n, name: 'uno' }, { id: 2n, name: 'dos' })))) },
];
