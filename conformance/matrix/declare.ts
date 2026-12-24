/**
 * 表の宣言: モデル・入口・DDL。SQL は、生成器が宣言から作る（ここに書く SQL は DDL と seed だけ）。
 */
import 'reflect-metadata';
import type { Column } from '../../src/Column';
import { belongsTo, column, hasMany, hasOne, model } from '../../src/decorators';
import type { DeriveColumnsOptions, DialectName, EmitSpec, Endpoint, EndpointSet, ModelClassLike } from '../../src/scp/index';
import { emitSpecFor } from '../harness';
import { linkDdl, linkDeclarations, linkTables } from './keys';
import { NAME_TABLES, nameDdl, nameDeclarations } from './names';
import { createSites, dropSites, handWritten } from './routes';
import { arraysOf, comparedOf, isApart, isText, KEY_TYPES, plainOf, rankOf, requiredDdl, typesOf, uniqueOf, type TypeRow } from './values';

/** 部品。名前は一意、数量は NOT NULL と CHECK。 */
@model('confm_items')
class MxItem {
  declare static id: Column<number, MxItem>;
  declare static grp: Column<number, MxItem>;
  declare static qty: Column<number, MxItem>;
  @column.number({ primaryKey: true }) id?: number;
  @column.number() grp?: number;
  @column.text() name?: string;
  @column.number() qty?: number;

  @hasMany(() => [MxItem.id, MxPart.item_id], { order: () => MxPart.id.asc() })
  declare parts: Promise<MxPart[]>;

  @hasMany(() => [MxItem.grp, MxPair.a], { order: () => MxPair.b.asc() })
  declare pairs: Promise<MxPair[]>;

  @hasOne(() => [MxItem.qty, MxAuto.qty])
  declare auto: Promise<MxAuto | null>;
}

/** 部品の子。`item_id` は外部キー。 */
@model('confm_parts')
class MxPart {
  declare static id: Column<number, MxPart>;
  declare static item_id: Column<number, MxPart>;
  @column.number({ primaryKey: true }) id?: number;
  @column.number() item_id?: number;
  @column.text() label?: string;

  @hasMany(() => [MxPart.id, MxTag.part_id], { order: () => MxTag.id.asc() })
  declare tags: Promise<MxTag[]>;

  @belongsTo(() => [MxPart.item_id, MxItem.id])
  declare item: Promise<MxItem | null>;

  /** 親の側のキーが重なる。並びの最初の 1 件が付く。 */
  @belongsTo(() => [MxPart.item_id, MxLoose.code], { order: () => MxLoose.label.asc() })
  declare owner: Promise<MxLoose | null>;
}

@model('confm_tags')
class MxTag {
  declare static id: Column<number, MxTag>;
  declare static part_id: Column<number, MxTag>;
  @column.number({ primaryKey: true }) id?: number;
  @column.number() part_id?: number;
  @column.text() word?: string;
}

/** 2 列の主キー。 */
@model('confm_pairs')
class MxPair {
  declare static a: Column<number, MxPair>;
  declare static b: Column<number, MxPair>;
  declare static label: Column<string, MxPair>;
  @column.number({ primaryKey: true }) a?: number;
  @column.number({ primaryKey: true }) b?: number;
  @column.text() label?: string;
}

/** 自動採番の主キー。 */
@model('confm_autos')
class MxAuto {
  declare static qty: Column<number, MxAuto>;
  @column.number({ primaryKey: true, autoIncrement: true }) id?: number;
  @column.text() name?: string;
  @column.number() qty?: number;
}

/** 主キーと宣言した列が、表では一意でない。 */
@model('confm_loose')
class MxLoose {
  declare static label: Column<string, MxLoose>;
  declare static code: Column<number, MxLoose>;
  @column.number({ primaryKey: true }) code?: number;
  @column.text() label?: string;

  @hasMany(() => [MxLoose.code, MxPart.item_id], { order: () => MxPart.id.asc() })
  declare parts: Promise<MxPart[]>;

  /** 1 件だけ付ける側。並びの最初が付く。 */
  @hasOne(() => [MxLoose.code, MxPart.item_id], { order: () => MxPart.id.desc() })
  declare last: Promise<MxPart | null>;
}

/** 2 列の主キーと宣言した列が、表では一意でない。 */
@model('confm_loose_pairs')
class MxLoosePair {
  declare static a: Column<number, MxLoosePair>;
  declare static b: Column<number, MxLoosePair>;
  @column.number({ primaryKey: true }) a?: number;
  @column.number({ primaryKey: true }) b?: number;
  @column.text() label?: string;

  @hasMany(() => [[MxLoosePair.a, MxPair.a], [MxLoosePair.b, MxPair.b]], { order: () => MxPair.label.asc() })
  declare pairs: Promise<MxPair[]>;

  @hasOne(() => [[MxLoosePair.a, MxPair.a], [MxLoosePair.b, MxPair.b]])
  declare pair: Promise<MxPair | null>;
}

/** 行の追加を、trigger が取りやめる（MySQL は、別のキーで書く）。 */
@model('confm_dropped')
class MxDropped {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() label?: string;
}

/** 文の行き先を見る表。既定の DB と、名前付きの DB（main）。 */
@model('confm_routes')
class MxRoute {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() name?: string;
}
@model('confm_routes', { connection: 'main' })
class MxNamed {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() name?: string;
}

/** 列の型を違えて宣言したモデル。`name` は文字列の列。 */
@model('confm_items')
class MxWrongType {
  @column.number({ primaryKey: true }) id?: number;
  @column.bigint('name') wrong?: bigint;
}

/** 全部の型の列を持つ表。`k` で 1 行を選ぶ（主キーではないので、読み取りは一覧を返す）。 */
function valuesModel(types: readonly TypeRow[]): ModelClassLike {
  class MxValue {}
  column.number({ primaryKey: true })(MxValue.prototype, 'id');
  column.number()(MxValue.prototype, 'k');
  for (const t of types) t.family()(MxValue.prototype, t.name);
  model('confm_values')(MxValue as never);
  return MxValue as unknown as ModelClassLike;
}

/** 必ず値の在る列（`n_…`）の表と、型ごとに一意な列の表。 */
function requiredModel(types: readonly TypeRow[], name: string, table: string): ModelClassLike {
  class Row {}
  Object.defineProperty(Row, 'name', { value: name });
  column.number({ primaryKey: true })(Row.prototype, 'id');
  column.number()(Row.prototype, 'k');
  for (const t of types) t.family()(Row.prototype, `n_${t.name}`);
  model(table)(Row as never);
  return Row as unknown as ModelClassLike;
}
function uniqueModel(types: readonly TypeRow[]): ModelClassLike {
  class MxUnique {}
  column.number()(MxUnique.prototype, 'k');
  for (const t of types) t.family()(MxUnique.prototype, t.name);
  model('confm_uniques')(MxUnique as never);
  return MxUnique as unknown as ModelClassLike;
}
/** 型ごとの軸: 比べる条件と SKIP、NOT NULL、行を返す書き込み、一意の列をキーにした upsert と更新。 */
function axes(d: DialectName, Value: ModelClassLike, together: readonly string[]): { endpoints: Record<string, Endpoint>; models: Record<string, unknown>; columnTypes: Record<string, string> } {
  const endpoints: Record<string, Endpoint> = {
    valuesAllNull: { kind: 'read', model: Value, select: ['k'], where: typesOf(d).map((t) => ({ kind: 'isNull' as const, column: t.name })), order: 'k ASC' },
  };
  for (const t of comparedOf(d)) {
    const compare = (op: 'ne' | 'lt' | 'le' | 'gt' | 'ge' | 'like') => ({ column: t.name, op, param: op, optional: true });
    endpoints[`skip_${t.name}`] = {
      kind: 'read', model: Value, select: ['k'], order: 'k ASC',
      where: [compare('ne'), compare('lt'), compare('le'), compare('gt'), compare('ge'), { kind: 'in', column: t.name, param: 'among', optional: true }, ...(isText(t) ? [compare('like')] : [])],
    };
    if (rankOf(t) !== undefined) endpoints[`after_${t.name}`] = { kind: 'read', model: Value, select: ['k'], where: [{ column: t.name, op: 'gt', param: 'above' }, { kind: 'isNotNull', column: t.name }], order: `${t.name} ASC, k ASC` };
  }
  const row = values('id', 'k', ...together);
  const back = { returning: ['id', ...together] };
  Object.assign(endpoints, {
    tripCreateBack: { kind: 'create', model: Value, values: row, ...back },
    tripCreateManyBack: { kind: 'createMany', model: Value, columns: ['id', 'k', ...together], param: 'rows', ...back },
    tripUpdateManyBack: { kind: 'updateMany', model: Value, keyColumns: ['id'], columns: together, param: 'rows', ...back },
    tripPutManyBack: { kind: 'createMany', model: Value, columns: ['id', 'k', ...together], param: 'rows', onConflict: ['id'], onConflictAction: 'update', ...back },
  } satisfies Record<string, Endpoint>);
  const required = plainOf(d);
  const MxRequired = requiredModel(required, 'MxRequired', 'confm_required');
  const cells = required.map((t) => `n_${t.name}`);
  Object.assign(endpoints, {
    needRead: { kind: 'read', model: MxRequired, select: ['id', ...cells], where: [eq('k')], order: 'id ASC' },
    needCreate: { kind: 'create', model: MxRequired, values: values('id', 'k', ...cells) },
    needCreateBack: { kind: 'create', model: MxRequired, values: values('id', 'k', ...cells), returning: ['id', ...cells] },
    needCreateMany: { kind: 'createMany', model: MxRequired, columns: ['id', 'k', ...cells], param: 'rows' },
    needUpdateMany: { kind: 'updateMany', model: MxRequired, keyColumns: ['id'], columns: cells, param: 'rows' },
    needPutMany: { kind: 'createMany', model: MxRequired, columns: ['id', 'k', ...cells], param: 'rows', onConflict: ['id'], onConflictAction: 'update' },
  } satisfies Record<string, Endpoint>);
  const lists = arraysOf(d);
  const MxLists = requiredModel(lists, 'MxRequiredLists', 'confm_values');
  if (lists.length > 0) {
    endpoints.needLists = { kind: 'read', model: MxLists, select: ['id', ...lists.map((t) => `n_${t.name}`)], view: { query: `SELECT id, ${lists.map((t) => `${t.name} AS n_${t.name}`).join(', ')} FROM confm_values WHERE k IN (1, 2)` }, order: 'id ASC' };
  }
  const MxUnique = uniqueModel(uniqueOf(d));
  for (const { name } of uniqueOf(d)) {
    endpoints[`putBy_${name}`] = { kind: 'create', model: MxUnique, values: values(name, 'k'), onConflict: [name], onConflictAction: 'update' };
    endpoints[`putManyBy_${name}`] = { kind: 'createMany', model: MxUnique, columns: [name, 'k'], param: 'rows', onConflict: [name], onConflictAction: 'update' };
    endpoints[`moveBy_${name}`] = { kind: 'updateMany', model: MxUnique, keyColumns: [name], columns: ['k'], param: 'rows' };
  }
  return { endpoints, models: { MxRequired, MxRequiredLists: MxLists, MxUnique }, columnTypes: Object.fromEntries([...required, ...lists].map((t) => [`n_${t.name}`, `${t.declared} NOT NULL`])) };
}

/** 1 つの型の列をキーにする親子（同じ作りの表 2 つ）。 */
function keyModels(name: string, t: TypeRow): { parent: ModelClassLike; child: ModelClassLike } {
  class Child {}
  class Parent {}
  Object.defineProperty(Child, 'name', { value: `MxKeyChild_${name}` });
  Object.defineProperty(Parent, 'name', { value: `MxKeyParent_${name}` });
  for (const c of [Child, Parent]) {
    column.number({ primaryKey: true })(c.prototype, 'id');
    t.family()(c.prototype, name);
  }
  const col = (c: unknown, k: string): Column<unknown, unknown> => (c as Record<string, Column<unknown, unknown>>)[k];
  hasMany((() => [col(Parent, name), col(Child, name)]) as never, { order: () => col(Child, 'id').asc() } as never)(Parent.prototype, 'children');
  model(`confm_kc_${name}`)(Child as never);
  model(`confm_kp_${name}`)(Parent as never);
  return { parent: Parent as unknown as ModelClassLike, child: Child as unknown as ModelClassLike };
}

const eq = (c: string, param = c) => ({ column: c, op: 'eq' as const, param });
const values = (...cs: string[]) => cs.map((c) => ({ column: c, param: c }));
const ITEM = ['id', 'grp', 'name', 'qty'] as const;

/** 3 つの DB で同じ入口。 */
const COMMON: EndpointSet = {
  // ── 戻り値の形: 0 か 1 行に決まる読み取り ──
  itemById: { kind: 'read', model: MxItem, where: [eq('id')] },
  itemByIdAndGrp: { kind: 'read', model: MxItem, where: [eq('id'), eq('grp')] },
  pairByKey: { kind: 'read', model: MxPair, where: [eq('a'), eq('b')] },
  firstItem: { kind: 'read', model: MxItem, order: 'id ASC', limit: 1 },
  viewFirst: { kind: 'read', model: MxItem, view: { query: 'SELECT id, grp, name, qty FROM confm_items WHERE grp = 1' }, order: 'id ASC', limit: 1 },
  looseByCode: { kind: 'read', model: MxLoose, where: [eq('code')] },
  // ── 一覧のままの読み取り ──
  itemsByGrp: { kind: 'read', model: MxItem, where: [eq('grp')], order: 'id ASC' },
  itemByName: { kind: 'read', model: MxItem, where: [eq('name')] },
  itemsIn: { kind: 'read', model: MxItem, where: [{ kind: 'in', column: 'id', param: 'ids' }], order: 'id ASC' },
  itemsPage: { kind: 'read', model: MxItem, order: 'id ASC', limit: { param: 'n' } },
  itemMaybeId: { kind: 'read', model: MxItem, where: [{ column: 'id', op: 'eq', param: 'id', optional: true }], order: 'id ASC' },
  pairsByA: { kind: 'read', model: MxPair, where: [eq('a')], order: 'b ASC' },
  pairsIn: { kind: 'read', model: MxPair, where: [{ kind: 'tupleIn', columns: ['a', 'b'], param: 'keys' }], order: 'a ASC, b ASC' },
  viewById: { kind: 'read', model: MxItem, view: { query: 'SELECT id, grp, name, qty FROM confm_items' }, where: [eq('id')] },
  // ── 親子 ──
  itemWithParts: { kind: 'read', model: MxItem, select: ['id', 'name'], where: [eq('id')], with: [{ name: 'parts', with: ['tags'] }] },
  itemsWithParts: { kind: 'read', model: MxItem, select: ['id', 'name'], order: 'id ASC', with: [{ name: 'parts', with: ['tags'] }] },
  partWithItem: { kind: 'read', model: MxPart, where: [eq('id')], with: ['item'] },
  partsWithItem: { kind: 'read', model: MxPart, where: [eq('item_id')], order: 'id ASC', with: ['item'] },
  looseWithParts: { kind: 'read', model: MxLoose, order: 'label ASC', with: ['parts'] },
  // キーが重なる親: 孫の段、1 件だけ付ける側、2 列のキー、view、2 つの親が持つ同じ子の子
  looseTree: { kind: 'read', model: MxLoose, order: 'label ASC', with: [{ name: 'parts', with: ['tags'] }, { name: 'last', with: ['tags'] }] },
  loosePairs: { kind: 'read', model: MxLoosePair, order: 'label ASC', with: ['pairs', 'pair'] },
  viewTwice: { kind: 'read', model: MxItem, select: ['id', 'name'], view: { query: 'SELECT id, name FROM confm_items UNION ALL SELECT id, name FROM confm_items' }, order: 'id ASC', with: [{ name: 'parts', with: ['tags'] }] },
  partsWithSiblings: { kind: 'read', model: MxPart, order: 'id ASC', with: [{ name: 'item', with: ['parts'] }] },
  partsWithOwner: { kind: 'read', model: MxPart, order: 'id ASC', with: ['owner'] },
  // 同じ親に、別の列でつなぐ関連を並べる
  partsWithItemAndTags: { kind: 'read', model: MxPart, order: 'id ASC', with: ['item', 'tags'] },
  partWithItemAndTags: { kind: 'read', model: MxPart, where: [eq('id')], with: ['item', 'tags'] },
  // item と owner は同じ列、間の tags は別の列でつなぐ
  partsWithSameAndOther: { kind: 'read', model: MxPart, order: 'id ASC', with: ['item', 'tags', 'owner'] },
  partWithSameAndOther: { kind: 'read', model: MxPart, where: [eq('id')], with: ['item', 'tags', 'owner'] },
  itemsWithThree: { kind: 'read', model: MxItem, order: 'id ASC', with: ['parts', 'pairs', 'auto'] },
  itemWithThree: { kind: 'read', model: MxItem, where: [eq('id')], with: ['auto', 'pairs', 'parts'] },
  itemsWithPartsOfBoth: { kind: 'read', model: MxItem, order: 'id ASC', with: [{ name: 'parts', with: ['item', 'tags'] }] },
  itemWithPartsOfBoth: { kind: 'read', model: MxItem, where: [eq('id')], with: [{ name: 'parts', with: ['item', 'tags'] }, 'pairs'] },
  // ── 作成 ──
  createItem: { kind: 'create', model: MxItem, values: values('id', 'grp', 'name', 'qty') },
  createItemBack: { kind: 'create', model: MxItem, values: values('id', 'grp', 'name', 'qty'), returning: ['id', 'name'] },
  createAutoBack: { kind: 'create', model: MxAuto, values: values('name', 'qty'), returning: ['id', 'name'] },
  createPart: { kind: 'create', model: MxPart, values: values('id', 'item_id', 'label') },
  createDropped: { kind: 'create', model: MxDropped, values: values('id', 'label') },
  createDroppedBack: { kind: 'create', model: MxDropped, values: values('id', 'label'), returning: ['id', 'label'] },
  // ── upsert ──
  putItem: { kind: 'create', model: MxItem, values: values('id', 'grp', 'name', 'qty'), onConflict: ['id'], onConflictAction: 'update' },
  putItemBack: { kind: 'create', model: MxItem, values: values('id', 'grp', 'name', 'qty'), onConflict: ['id'], onConflictAction: 'update', returning: ['id', 'name', 'qty'] },
  keepItem: { kind: 'create', model: MxItem, values: values('id', 'grp', 'name', 'qty'), onConflict: ['id'], onConflictAction: 'ignore' },
  keepItemBack: { kind: 'create', model: MxItem, values: values('id', 'grp', 'name', 'qty'), onConflict: ['id'], onConflictAction: 'ignore', returning: ['id', 'name', 'qty'] },
  putPair: { kind: 'create', model: MxPair, values: values('a', 'b', 'label'), onConflict: ['a', 'b'], onConflictAction: 'update' },
  putPairBack: { kind: 'create', model: MxPair, values: values('a', 'b', 'label'), onConflict: ['a', 'b'], onConflictAction: 'update', returning: ['a', 'b', 'label'] },
  putAutoBack: { kind: 'create', model: MxAuto, values: values('name', 'qty'), onConflict: ['name'], onConflictAction: 'update', returning: ['id', 'name', 'qty'] },
  // ── まとめて ──
  createItems: { kind: 'createMany', model: MxItem, columns: [...ITEM], param: 'rows' },
  createItemsBack: { kind: 'createMany', model: MxItem, columns: [...ITEM], param: 'rows', returning: ['id', 'name'] },
  putItems: { kind: 'createMany', model: MxItem, columns: [...ITEM], param: 'rows', onConflict: ['id'], onConflictAction: 'update' },
  putItemsBack: { kind: 'createMany', model: MxItem, columns: [...ITEM], param: 'rows', onConflict: ['id'], onConflictAction: 'update', returning: ['id', 'qty'] },
  keepItems: { kind: 'createMany', model: MxItem, columns: [...ITEM], param: 'rows', onConflict: ['id'], onConflictAction: 'ignore' },
  putPairs: { kind: 'createMany', model: MxPair, columns: ['a', 'b', 'label'], param: 'rows', onConflict: ['a', 'b'], onConflictAction: 'update' },
  updateItems: { kind: 'updateMany', model: MxItem, keyColumns: ['id'], columns: ['qty'], param: 'rows' },
  updateItemsBack: { kind: 'updateMany', model: MxItem, keyColumns: ['id'], columns: ['qty'], param: 'rows', returning: ['id', 'qty'] },
  removeItems: { kind: 'deleteMany', model: MxItem, keyColumn: 'id', param: 'ids' },
  removeItemsBack: { kind: 'deleteMany', model: MxItem, keyColumn: 'id', param: 'ids', returning: ['id', 'name'] },
  // ── 更新・削除 ──
  setQty: { kind: 'update', model: MxItem, set: values('qty'), where: [eq('id')] },
  setQtyBack: { kind: 'update', model: MxItem, set: values('qty'), where: [eq('id')], returning: ['id', 'qty'] },
  setGrpQtyBack: { kind: 'update', model: MxItem, set: values('qty'), where: [eq('grp')], returning: ['id', 'qty'] },
  removeItem: { kind: 'delete', model: MxItem, where: [eq('id')] },
  removeItemBack: { kind: 'delete', model: MxItem, where: [eq('id')], returning: ['id', 'name'] },
  removeGrpBack: { kind: 'delete', model: MxItem, where: [eq('grp')], returning: ['id', 'name'] },
  // ── 行き先 ──
  routeById: { kind: 'read', model: MxRoute, where: [eq('id')] },
  createRoute: { kind: 'create', model: MxRoute, values: values('id', 'name') },
  createRouteBack: { kind: 'create', model: MxRoute, values: values('id', 'name'), returning: ['id', 'name'] },
  namedById: { kind: 'read', model: MxNamed, where: [eq('id')] },
  createNamed: { kind: 'create', model: MxNamed, values: values('id', 'name') },
  createNamedBack: { kind: 'create', model: MxNamed, values: values('id', 'name'), returning: ['id', 'name'] },
  renameNamedBack: { kind: 'update', model: MxNamed, set: values('name'), where: [eq('id')], returning: ['id', 'name'] },
  removeNamedBack: { kind: 'delete', model: MxNamed, where: [eq('id')], returning: ['id', 'name'] },
  // ── 失敗 ──
  /** 並びの書き方を誤った文。 */
  brokenOrder: { kind: 'read', model: MxItem, order: 'id ASC ASC' },
  wrongType: { kind: 'read', model: MxWrongType, order: 'id ASC' },
};

/** 型ごとの入口と、DB ごとの全部の宣言。 */
export function specFor(dialect: DialectName): EmitSpec {
  const types = typesOf(dialect);
  const Value = valuesModel(types);
  const endpoints: Record<string, Endpoint> = { ...COMMON };
  const models: Record<string, unknown> = { MxItem, MxPart, MxTag, MxPair, MxAuto, MxLoose, MxLoosePair, MxDropped, MxRoute, MxNamed };
  const columnTypes: Record<string, string> = { wrong: 'BIGINT' };
  for (const t of types) {
    columnTypes[t.name] = t.declared;
    endpoints[`read_${t.name}`] = { kind: 'read', model: Value, select: [t.name], where: [eq('k')] };
    // 配列の列は、生成器が引数の型を持たないため、書く入口・探す入口を宣言できない。
    if (t.declared.endsWith('[]')) continue;
    endpoints[`write_${t.name}`] = { kind: 'update', model: Value, set: values(t.name), where: [eq('id')] };
    endpoints[`find_${t.name}`] = { kind: 'read', model: Value, select: ['k'], where: [eq(t.name)], order: 'k ASC' };
    endpoints[`among_${t.name}`] = { kind: 'read', model: Value, select: ['k'], where: [{ kind: 'in', column: t.name, param: 'list' }], order: 'k ASC' };
  }
  // 値の往復: 1 行に、全部の型の列を持つ。別にする型は、その列だけの入口を持つ。
  const written = types.filter((t) => !t.declared.endsWith('[]'));
  const together = written.filter((t) => !isApart(t)).map((t) => t.name);
  endpoints.tripRead = { kind: 'read', model: Value, select: ['id', ...together], where: [eq('k')], order: 'id ASC' };
  for (const [suffix, columns] of [['', together], ...written.filter(isApart).map((t) => [`_${t.name}`, [t.name]] as const)] as const) {
    const row = values('id', 'k', ...columns);
    Object.assign(endpoints, {
      [`tripCreate${suffix}`]: { kind: 'create', model: Value, values: row },
      [`tripUpdate${suffix}`]: { kind: 'update', model: Value, set: values(...columns), where: [eq('id')] },
      [`tripPut${suffix}`]: { kind: 'create', model: Value, values: row, onConflict: ['id'], onConflictAction: 'update' },
      [`tripCreateMany${suffix}`]: { kind: 'createMany', model: Value, columns: ['id', 'k', ...columns], param: 'rows' },
      [`tripUpdateMany${suffix}`]: { kind: 'updateMany', model: Value, keyColumns: ['id'], columns, param: 'rows' },
      [`tripPutMany${suffix}`]: { kind: 'createMany', model: Value, columns: ['id', 'k', ...columns], param: 'rows', onConflict: ['id'], onConflictAction: 'update' },
    } satisfies Record<string, Endpoint>);
  }
  const more = axes(dialect, Value, together);
  Object.assign(endpoints, more.endpoints);
  Object.assign(models, more.models);
  Object.assign(columnTypes, more.columnTypes);
  for (const name of KEY_TYPES[dialect]) {
    const { parent, child } = keyModels(name, types.find((t) => t.name === name)!);
    models[(parent as unknown as { name: string }).name] = parent;
    models[(child as unknown as { name: string }).name] = child;
    endpoints[`tree_${name}`] = { kind: 'read', model: parent, order: 'id ASC', with: ['children'] };
  }
  const links = linkDeclarations(dialect);
  Object.assign(endpoints, links.endpoints);
  Object.assign(models, links.models);
  Object.assign(columnTypes, links.columnTypes);
  const names = nameDeclarations(dialect);
  Object.assign(endpoints, names.endpoints);
  Object.assign(models, names.models);
  if (dialect === 'sqlite') {
    const vectors = emitSpecFor('sqlite');
    Object.assign(endpoints, vectors.endpoints);
    Object.assign(columnTypes, vectors.columnOptions?.columnTypes);
    const own = (n: string): ModelClassLike | undefined => models[n] as ModelClassLike | undefined;
    return { behavior: 'MatrixSqlite', dialect, endpoints, models: (n) => own(n) ?? vectors.models!(n), columnOptions: { columnTypes } };
  }
  const columnOptions: DeriveColumnsOptions = { columnTypes };
  return { behavior: `Matrix${dialect[0].toUpperCase()}${dialect.slice(1)}`, dialect, endpoints, models: (n) => models[n] as ModelClassLike, columnOptions };
}

/** 書き込みの入口と、そのトランザクションを開く名前付きの DB。 */
export function writesOf(dialect: DialectName): ReadonlyMap<string, string | undefined> {
  const generated = Object.entries(specFor(dialect).endpoints).filter(([, e]) => e.kind !== 'read').map(([name, e]): [string, string | undefined] => [name, e.model === MxNamed ? 'main' : undefined]);
  return new Map([...generated, ...handWritten(dialect).filter((h) => h.write).map((h): [string, string | undefined] => [h.name, h.db ?? undefined])]);
}

/** 表を消す文と、作る文。どの表も `confm_` で始まる。 */
export function drop(dialect: DialectName): string[] {
  const names = ['confm_tags', 'confm_parts', 'confm_items', 'confm_pairs', 'confm_autos', 'confm_loose', 'confm_loose_pairs', 'confm_dropped', 'confm_values', 'confm_required', 'confm_uniques', ...KEY_TYPES[dialect].flatMap((k) => [`confm_kc_${k}`, `confm_kp_${k}`]), ...linkTables(dialect), ...NAME_TABLES];
  return [...names.map((t) => `DROP TABLE IF EXISTS ${t}`), ...(dialect === 'postgres' ? ['DROP FUNCTION IF EXISTS confm_drop_row'] : []), ...dropSites(dialect)];
}

export function ddl(dialect: DialectName): string[] {
  const types = typesOf(dialect);
  const most = Math.max(...types.map((t) => t.samples.length));
  const auto = { postgres: 'SERIAL PRIMARY KEY', mysql: 'INT AUTO_INCREMENT PRIMARY KEY', sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT' }[dialect];
  const keys = KEY_TYPES[dialect];
  const typeOf = (name: string): TypeRow => types.find((t) => t.name === name)!;

  return [
    ...drop(dialect),
    ...createSites(dialect),
    'CREATE TABLE confm_items (id INT PRIMARY KEY, grp INT NOT NULL, name VARCHAR(40) UNIQUE, qty INT NOT NULL, CONSTRAINT confm_qty CHECK (qty >= 0))',
    'CREATE TABLE confm_parts (id INT PRIMARY KEY, item_id INT NOT NULL, label VARCHAR(40), FOREIGN KEY (item_id) REFERENCES confm_items (id))',
    'CREATE TABLE confm_tags (id INT PRIMARY KEY, part_id INT NOT NULL, word VARCHAR(40))',
    'CREATE TABLE confm_pairs (a INT NOT NULL, b INT NOT NULL, label VARCHAR(40), PRIMARY KEY (a, b))',
    `CREATE TABLE confm_autos (id ${auto}, name VARCHAR(40) UNIQUE, qty INT)`,
    'CREATE TABLE confm_loose (code INT, label VARCHAR(40))',
    "INSERT INTO confm_loose (code, label) VALUES (1, 'x'), (2, 'y'), (2, 'z')",
    'CREATE TABLE confm_loose_pairs (a INT, b INT, label VARCHAR(40))',
    "INSERT INTO confm_loose_pairs (a, b, label) VALUES (1, 2, 'x'), (1, 2, 'y'), (2, 1, 'z')",
    'CREATE TABLE confm_dropped (id INT PRIMARY KEY, label VARCHAR(40))',
    ...{
      postgres: ['CREATE FUNCTION confm_drop_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$', 'CREATE TRIGGER confm_drop_row BEFORE INSERT ON confm_dropped FOR EACH ROW EXECUTE FUNCTION confm_drop_row()'],
      mysql: ['CREATE TRIGGER confm_drop_row BEFORE INSERT ON confm_dropped FOR EACH ROW SET NEW.id = NEW.id + 1000'],
      sqlite: ['CREATE TRIGGER confm_drop_row BEFORE INSERT ON confm_dropped BEGIN SELECT RAISE(IGNORE); END'],
    }[dialect],
    `CREATE TABLE confm_values (id INT PRIMARY KEY, k INT, ${types.map((t) => `${t.name} ${t.ddl}`).join(', ')})`,
    `CREATE TABLE confm_required (id INT PRIMARY KEY, k INT, ${plainOf(dialect).map((t) => `n_${t.name} ${requiredDdl(t)}`).join(', ')})`,
    `CREATE TABLE confm_uniques (k INT, ${uniqueOf(dialect).map((t) => `${t.name} ${t.ddl} UNIQUE`).join(', ')})`,
    'INSERT INTO confm_values (id, k) VALUES (0, 0)',
    ...Array.from({ length: most }, (_, i) => {
      const has = types.filter((t) => t.samples[i] !== undefined);
      return `INSERT INTO confm_values (id, k, ${has.map((t) => t.name).join(', ')}) VALUES (${i + 1}, ${i + 1}, ${has.map((t) => t.samples[i].lit).join(', ')})`;
    }),
    ...linkDdl(dialect),
    ...nameDdl(dialect),
    ...keys.flatMap((k) => {
      const t = typeOf(k);
      return ['kp', 'kc'].flatMap((p) => [
        `CREATE TABLE confm_${p}_${k} (id INT PRIMARY KEY, ${k} ${t.ddl})`,
        ...t.samples.slice(0, 2).map((s, i) => `INSERT INTO confm_${p}_${k} (id, ${k}) VALUES (${i + 1}, ${s.lit})`),
      ]);
    }),
  ];
}

/** 部品・子・孫・組・採番の表を、決めた行に戻す文。 */
export const RESET: readonly string[] = [
  'DELETE FROM confm_values WHERE id = 0 OR id >= 100', 'DELETE FROM confm_required', 'DELETE FROM confm_uniques', 'INSERT INTO confm_values (id, k) VALUES (0, 0)',
  'DELETE FROM confm_tags', 'DELETE FROM confm_parts', 'DELETE FROM confm_items', 'DELETE FROM confm_pairs', 'DELETE FROM confm_autos', 'DELETE FROM confm_dropped',
  "INSERT INTO confm_items (id, grp, name, qty) VALUES (1, 1, 'one', 10), (2, 1, 'two', 20), (3, 2, 'three', 30)",
  "INSERT INTO confm_parts (id, item_id, label) VALUES (11, 1, 'p11'), (12, 1, 'p12'), (21, 2, 'p21')",
  "INSERT INTO confm_tags (id, part_id, word) VALUES (111, 11, 't111'), (211, 21, 't211')",
  "INSERT INTO confm_pairs (a, b, label) VALUES (1, 1, 'aa'), (1, 2, 'ab'), (2, 1, 'ba')",
];
