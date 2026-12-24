/** 表の手順と期待値。型ごとの値は `values.ts` から作る。 */
import { CONNECTIONS } from './route-cases';
import { NO_NULL_LIST } from './coverage';
import { writesOf } from './declare';
import { LINK_CASES } from './keys';
import { arraysOf, comparedOf, isApart, isText, KEY_TYPES, plainOf, rankOf, sameOf, textOf, typesOf, uniqueOf, type Known, type Sample, type TypeRow } from './values';
import { NAME_CASES } from './names';
import { VECTORS } from './vectors';
import {
  anyOrder, batch, call, DIALECTS, fails, NONE, one, query, row, rows, selects, sql, tx, value, wrote,
  type Case, type Dialect, type Expect, type Input, type Step, type Value,
} from './model';

const ITEM1 = { id: 1n, grp: 1n, name: 'one', qty: 10n };
const ITEM2 = { id: 2n, grp: 1n, name: 'two', qty: 20n };
const ITEM3 = { id: 3n, grp: 2n, name: 'three', qty: 30n };
const NEW = { id: 9n, grp: 9n, name: 'nine', qty: 90n };
const TREE1 = { id: 1n, name: 'one', parts: [{ id: 11n, item_id: 1n, label: 'p11', tags: [{ id: 111n, part_id: 11n, word: 't111' }] }, { id: 12n, item_id: 1n, label: 'p12', tags: [] }] };
const TREE2 = { id: 2n, name: 'two', parts: [{ id: 21n, item_id: 2n, label: 'p21', tags: [{ id: 211n, part_id: 21n, word: 't211' }] }] };
const TREE3 = { id: 3n, name: 'three', parts: [] };

const text = (d: Dialect, e: string): string => (d === 'mysql' ? `CAST(${e} AS CHAR)` : `CAST(${e} AS TEXT)`);
/** `confm_items` の行を `id:grp:name:qty` で読む。 */
const items = (d: Dialect, ...want: string[]): Step => {
  const cols = ['id', 'grp', 'name', 'qty'].map((c) => text(d, c));
  const line = d === 'mysql' ? `CONCAT_WS(':', ${cols.join(', ')})` : cols.join(" || ':' || ");
  return query(`SELECT ${line} AS v FROM confm_items ORDER BY id`, want.map((v) => ({ v })));
};
const I = ['1:1:one:10', '2:1:two:20', '3:2:three:30'];
const pairs = (d: Dialect, ...want: string[]): Step => {
  const cols = ['a', 'b', 'label'].map((c) => text(d, c));
  return query(`SELECT ${d === 'mysql' ? `CONCAT_WS(':', ${cols.join(', ')})` : cols.join(" || ':' || ")} AS v FROM confm_pairs ORDER BY a, b`, want.map((v) => ({ v })));
};

/** 戻り値の形（宣言から件数が決まる入口と、決まらない入口）。 */
const SHAPES: readonly Case[] = [
  { id: '主キーで読む', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: () => [call('itemById', { id: 1n }, one(ITEM1)), call('itemById', { id: 99n }, NONE)] },
  { id: '主キーとほかの列で読む', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: () => [call('itemByIdAndGrp', { id: 1n, grp: 1n }, one(ITEM1)), call('itemByIdAndGrp', { id: 1n, grp: 2n }, NONE)] },
  { id: '2 列の主キーで読む', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: () => [call('pairByKey', { a: 1n, b: 2n }, one({ a: 1n, b: 2n, label: 'ab' })), call('pairByKey', { a: 9n, b: 9n }, NONE)] },
  { id: 'limit 1 で読む', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: () => [call('firstItem', {}, one(ITEM1)), sql('DELETE FROM confm_parts'), sql('DELETE FROM confm_items'), call('firstItem', {}, NONE)] },
  { id: 'view を limit 1 で読む', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: () => [call('viewFirst', {}, one(ITEM1))] },
  { id: '主キーで親子孫を読む', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: () => [call('itemWithParts', { id: 1n }, one(TREE1)), call('itemWithParts', { id: 3n }, one(TREE3)), call('itemWithParts', { id: 99n }, NONE)] },
  { id: '主キーで子から親を読む', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: () => [call('partWithItem', { id: 11n }, one({ id: 11n, item_id: 1n, label: 'p11', item: ITEM1 }))] },
  { id: '行を返さない作成・更新・削除', verifies: '@verifies FR-102', item: 1, detail: '戻り値の形', steps: (d) => [call('createItem', NEW, wrote(1)), call('setQty', { id: 9n, qty: 91n }, wrote(1)), call('setQty', { id: 99n, qty: 1n }, wrote(0)), items(d, ...I, '9:9:nine:91'), call('removeItem', { id: 9n }, wrote(1)), call('removeItem', { id: 9n }, wrote(0)), items(d, ...I)] },
  { id: '行を返す作成', verifies: '@verifies FR-102', item: 1, detail: '戻り値の形', steps: (d) => [call('createItemBack', NEW, row({ id: 9n, name: 'nine' })), items(d, ...I, '9:9:nine:90')] },
  { id: '採番した行を返す作成', verifies: '@verifies FR-102', item: 1, detail: '戻り値の形', steps: (d) => [sql(d === 'postgres' ? "SELECT setval('confm_autos_id_seq', 500)" : d === 'mysql' ? 'ALTER TABLE confm_autos AUTO_INCREMENT = 501' : "INSERT INTO confm_autos (id, name) VALUES (500, 'first')"), call('createAutoBack', { name: 'auto', qty: 1n }, row({ id: 501n, name: 'auto' }))] },
  { id: '主キーで更新して行を返す', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: (d) => [call('setQtyBack', { id: 1n, qty: 11n }, one({ id: 1n, qty: 11n })), call('setQtyBack', { id: 1n, qty: 11n }, one({ id: 1n, qty: 11n })), call('setQtyBack', { id: 99n, qty: 1n }, NONE), items(d, '1:1:one:11', I[1], I[2])] },
  { id: '主キーで削除して行を返す', verifies: '@verifies FR-101', item: 1, detail: '戻り値の形', steps: (d) => [call('removeItemBack', { id: 3n }, one({ id: 3n, name: 'three' })), call('removeItemBack', { id: 3n }, NONE), items(d, I[0], I[1])] },
  { id: '件数が決まらない読み取りは一覧', verifies: '@verifies FR-103', item: 1, detail: '一覧のままの入口', steps: () => [
    call('itemsByGrp', { grp: 1n }, rows(ITEM1, ITEM2)), call('itemsByGrp', { grp: 99n }, rows()), call('itemByName', { name: 'two' }, rows(ITEM2)),
    call('itemsIn', { ids: [3n, 1n] }, rows(ITEM1, ITEM3)), call('itemsIn', { ids: [] }, rows()), call('itemsPage', { n: 1n }, rows(ITEM1)),
    call('itemMaybeId', { id: 2n }, rows(ITEM2)), call('itemMaybeId', { id: null }, rows(ITEM1, ITEM2, ITEM3)),
    call('pairsByA', { a: 1n }, rows({ a: 1n, b: 1n, label: 'aa' }, { a: 1n, b: 2n, label: 'ab' })), call('viewById', { id: 1n }, rows(ITEM1)),
  ] },
  { id: '2 列のキーの一覧で読む', verifies: '@verifies FR-103', item: 1, detail: '一覧のままの入口', steps: (d) => [call('pairsIn', d === 'postgres' ? { keys_a: [1n, 2n], keys_b: [2n, 1n] } : { keys: [[1n, 2n], [2n, 1n]] }, rows({ a: 1n, b: 2n, label: 'ab' }, { a: 2n, b: 1n, label: 'ba' }))] },
  { id: '件数が決まらない更新・削除は一覧', verifies: '@verifies FR-103', item: 1, detail: '一覧のままの入口', steps: (d) => [
    call('setGrpQtyBack', { grp: 1n, qty: 5n }, anyOrder({ id: 1n, qty: 5n }, { id: 2n, qty: 5n })), call('setGrpQtyBack', { grp: 99n, qty: 5n }, rows()),
    call('removeGrpBack', { grp: 2n }, rows({ id: 3n, name: 'three' })), call('removeGrpBack', { grp: 99n }, rows()), items(d, '1:1:one:5', '2:1:two:5'),
  ] },
  { id: '親子孫の一覧', verifies: '@verifies FR-103', item: 1, detail: '一覧のままの入口', steps: () => [call('itemsWithParts', {}, rows(TREE1, TREE2, TREE3))] },
];

/** 同じ子を 2 つの親が持つ時（部品 11・12 の親は、同じ 1）。片方を書き換えて、もう片方を見る。 */
const SHARED: readonly Case[] = [
  { id: '同じ子を 2 つの親が持つ', verifies: '@verifies FR-106', item: 1, detail: '同じ子の値', steps: () => [{ do: 'share', entry: 'partsWithItem', input: { item_id: 1n }, field: 'item', column: 'name', expect: value('one') }] },
];

const P = [11n, 12n, 21n].map((id) => ({ id, item_id: id / 10n, label: `p${id}` }));
const TAGGED = P.map((p, i) => ({ ...p, tags: [[{ id: 111n, part_id: 11n, word: 't111' }], [], [{ id: 211n, part_id: 21n, word: 't211' }]][i] }));
/** 同じキーの親が 2 件以上ある時も、子は全部の親に付く。1 件だけ付ける側は、並びの最初の 1 件。 */
const DOUBLED: readonly Case[] = [
  { id: '同じキーの親が 2 件ある', verifies: '@verifies FR-106', item: 1, detail: 'キーが重なる親', steps: () => [call('looseWithParts', {}, rows(
    { code: 1n, label: 'x', parts: [{ id: 11n, item_id: 1n, label: 'p11' }, { id: 12n, item_id: 1n, label: 'p12' }] },
    { code: 2n, label: 'y', parts: [{ id: 21n, item_id: 2n, label: 'p21' }] }, { code: 2n, label: 'z', parts: [{ id: 21n, item_id: 2n, label: 'p21' }] },
  ))] },
  { id: '同じキーの親の、子と孫', item: 1, detail: 'キーが重なる親', steps: () => [call('looseTree', {}, rows(
    { code: 1n, label: 'x', parts: [TAGGED[0], TAGGED[1]], last: TAGGED[1] }, { code: 2n, label: 'y', parts: [TAGGED[2]], last: TAGGED[2] }, { code: 2n, label: 'z', parts: [TAGGED[2]], last: TAGGED[2] },
  ))] },
  { id: '同じ 2 列のキーの親', item: 1, detail: 'キーが重なる親', steps: () => [call('loosePairs', {}, rows(...([[1n, 2n, 'x', 'ab'], [1n, 2n, 'y', 'ab'], [2n, 1n, 'z', 'ba']] as const).map(([a, b, label, to]) => {
    const pair = { a, b, label: to };
    return { a, b, label, pairs: [pair], pair };
  })))] },
  { id: '同じ行を 2 回返す view', item: 1, detail: 'キーが重なる親', steps: () => [call('viewTwice', {}, rows(TREE1, TREE1, TREE2, TREE2, TREE3, TREE3))] },
  { id: '2 つの親が持つ同じ子の、その子', item: 1, detail: 'キーが重なる親', steps: () => [call('partsWithSiblings', {}, rows(...P.map((p) => ({ ...p, item: { ...(p.item_id === 1n ? ITEM1 : ITEM2), parts: P.filter((s) => s.item_id === p.item_id) } }))))] },
  { id: '付ける先の候補が 2 件ある', item: 1, detail: 'キーが重なる親', steps: () => [call('partsWithOwner', {}, rows(...P.map((p) => ({ ...p, owner: { code: p.item_id, label: p.item_id === 1n ? 'x' : 'y' } }))))] },
];

const PAIRS_OF = (grp: bigint): readonly Value[] => (grp === 1n ? [{ a: 1n, b: 1n, label: 'aa' }, { a: 1n, b: 2n, label: 'ab' }] : [{ a: 2n, b: 1n, label: 'ba' }]);
const AUTO = { id: 700n, name: 'auto', qty: 20n };
const autoRow = sql("INSERT INTO confm_autos (id, name, qty) VALUES (700, 'auto', 20)");
const BOTH = P.map((p, i) => ({ ...p, item: p.item_id === 1n ? ITEM1 : ITEM2, tags: TAGGED[i].tags }));
const SAME_AND_OTHER = BOTH.map((p) => ({ ...p, owner: { code: p.item_id, label: p.item_id === 1n ? 'x' : 'y' } }));
const THREE = [ITEM1, ITEM2, ITEM3].map((item) => ({ ...item, parts: P.filter((p) => p.item_id === item.id), pairs: PAIRS_OF(item.grp), auto: item.id === 2n ? AUTO : null }));
const BOTHS = [ITEM1, ITEM2, ITEM3].map((item) => ({ ...item, parts: BOTH.filter((p) => p.item_id === item.id) }));
/** 同じ親の関連が、それぞれ別の列でつながる。 */
const BESIDE: readonly Case[] = [
  { id: '親と子を並べて読む', item: 1, detail: '別の列でつなぐ関連', steps: () => [selects(3, [call('partsWithItemAndTags', {}, rows(...BOTH))]), selects(3, [call('partWithItemAndTags', { id: 11n }, one(BOTH[0]))]), selects(1, [call('partWithItemAndTags', { id: 99n }, NONE)])] },
  { id: '同じ列でつなぐ関連 2 つの間に、別の列の関連', item: 1, detail: '別の列でつなぐ関連', steps: () => [selects(4, [call('partsWithSameAndOther', {}, rows(...SAME_AND_OTHER))]), selects(4, [call('partWithSameAndOther', { id: 21n }, one(SAME_AND_OTHER[2]))])] },
  { id: '別の列でつなぐ関連が 3 つ', item: 1, detail: '別の列でつなぐ関連', steps: () => [autoRow, selects(4, [call('itemsWithThree', {}, rows(...THREE))]), selects(4, [call('itemWithThree', { id: 2n }, one(THREE[1]))]), selects(4, [call('itemWithThree', { id: 3n }, one(THREE[2]))])] },
  { id: '子に、親と孫を並べて読む', item: 1, detail: '別の列でつなぐ関連', steps: () => [selects(4, [call('itemsWithPartsOfBoth', {}, rows(...BOTHS))]), selects(5, [call('itemWithPartsOfBoth', { id: 1n }, one({ ...BOTHS[0], pairs: PAIRS_OF(1n) }))]), selects(3, [call('itemWithPartsOfBoth', { id: 3n }, one({ ...BOTHS[2], pairs: PAIRS_OF(2n) }))])] },
];

/** まとめて書く入口と、一覧で探す入口の、空の一覧（`[]`）と無い一覧（`null`）。どちらも 0 行で、表は変わらない。 */
const emptyLists = (list: Value): Case['steps'] => (d) => {
  const lists = (...columns: string[]): Input => (d === 'postgres' ? Object.fromEntries(columns.map((c) => [`rows_${c}`, list])) : { rows: list });
  const ITEM_LISTS = lists('id', 'grp', 'name', 'qty');
  return [
    call('createItems', ITEM_LISTS, wrote(0)), call('createItemsBack', ITEM_LISTS, rows()), call('putItems', ITEM_LISTS, wrote(0)), call('keepItems', ITEM_LISTS, wrote(0)),
    call('updateItems', lists('id', 'qty'), wrote(0)), call('updateItemsBack', lists('id', 'qty'), rows()), call('removeItems', { ids: list }, wrote(0)), call('removeItemsBack', { ids: list }, rows()),
    call('itemsIn', { ids: list }, rows()), call('pairsIn', d === 'postgres' ? { keys_a: list, keys_b: list } : { keys: list }, rows()), items(d, ...I),
  ];
};
const EMPTY: readonly Case[] = [
  { id: '空の一覧', item: 1, detail: '空の一覧', steps: emptyLists([]) },
  { id: '無い一覧', item: 1, detail: '無い一覧', except: NO_NULL_LIST, steps: emptyLists(null) },
];

/** upsert とまとめての書き込み。 */
const WRITES: readonly Case[] = [
  { id: 'upsert の更新', item: 1, detail: 'upsert', steps: (d) => [call('putItem', NEW, wrote(1)), call('putItem', { ...ITEM1, qty: 99n }, wrote(d === 'mysql' ? 2 : 1)), items(d, '1:1:one:99', I[1], I[2], '9:9:nine:90')] },
  { id: 'upsert の更新で行を返す', item: 1, detail: 'upsert', steps: (d) => [call('putItemBack', NEW, row({ id: 9n, name: 'nine', qty: 90n })), call('putItemBack', { ...ITEM1, qty: 99n }, row({ id: 1n, name: 'one', qty: 99n })), items(d, '1:1:one:99', I[1], I[2], '9:9:nine:90')] },
  { id: '値が変わらない upsert で行を返す', item: 1, detail: 'upsert', steps: (d) => [call('putItemBack', ITEM1, row({ id: 1n, name: 'one', qty: 10n })), items(d, ...I)] },
  { id: '採番の主キーと、別の一意の列での upsert', item: 1, detail: 'upsert', steps: () => [
    sql("INSERT INTO confm_autos (id, name, qty) VALUES (600, 'auto', 1)"), call('putAutoBack', { name: 'auto', qty: 2n }, row({ id: 600n, name: 'auto', qty: 2n })), call('putAutoBack', { name: 'auto', qty: 2n }, row({ id: 600n, name: 'auto', qty: 2n })),
  ] },
  { id: 'upsert の無視', item: 1, detail: 'upsert', steps: (d) => [call('keepItem', NEW, wrote(1)), call('keepItem', { ...ITEM1, qty: 99n }, wrote(d === 'mysql' ? 1 : 0)), items(d, ...I, '9:9:nine:90')] },
  { id: 'upsert の無視で行を返す', item: 1, detail: 'upsert', steps: (d) => [call('keepItemBack', NEW, one({ id: 9n, name: 'nine', qty: 90n })), call('keepItemBack', { ...ITEM1, qty: 99n }, NONE), items(d, ...I, '9:9:nine:90')] },
  { id: '2 列のキーの upsert', item: 1, detail: 'upsert', steps: (d) => [call('putPair', { a: 1n, b: 2n, label: 'AB' }, wrote(d === 'mysql' ? 2 : 1)), call('putPairBack', { a: 2n, b: 2n, label: 'bb' }, row({ a: 2n, b: 2n, label: 'bb' })), pairs(d, '1:1:aa', '1:2:AB', '2:1:ba', '2:2:bb')] },
  { id: 'まとめて作る', item: 1, detail: 'まとめて書く', steps: (d) => [call('createItems', batch(d, [NEW, { ...NEW, id: 8n, name: null }]), wrote(2)), query(`SELECT ${text(d, 'COUNT(*)')} AS v FROM confm_items WHERE name IS NULL AND id = 8`, [{ v: '1' }]), call('createItemsBack', batch(d, [{ ...NEW, id: 6n, name: 'six' }, { ...NEW, id: 7n, name: 'seven' }]), anyOrder({ id: 6n, name: 'six' }, { id: 7n, name: 'seven' }))] },
  { id: 'まとめての upsert', item: 1, detail: 'まとめて書く', steps: (d) => [
    call('putItems', batch(d, [{ ...ITEM1, qty: 11n }, NEW]), wrote(d === 'mysql' ? 3 : 2)), items(d, '1:1:one:11', I[1], I[2], '9:9:nine:90'),
    call('putItemsBack', batch(d, [{ ...ITEM1, qty: 12n }, NEW]), anyOrder({ id: 1n, qty: 12n }, { id: 9n, qty: 90n })),
    call('keepItems', batch(d, [{ ...ITEM1, qty: 99n }, { ...NEW, id: 8n, name: 'eight' }]), wrote(1)), items(d, '1:1:one:12', I[1], I[2], '8:9:eight:90', '9:9:nine:90'),
    call('putPairs', batch(d, [{ a: 1n, b: 1n, label: 'AA' }, { a: 3n, b: 1n, label: 'ca' }]), wrote(d === 'mysql' ? 3 : 2)), pairs(d, '1:1:AA', '1:2:ab', '2:1:ba', '3:1:ca'),
  ] },
  { id: 'まとめて更新・削除', item: 1, detail: 'まとめて書く', steps: (d) => [
    call('updateItems', batch(d, [{ id: 1n, qty: 11n }, { id: 99n, qty: 1n }]), wrote(1)), call('updateItemsBack', batch(d, [{ id: 2n, qty: 22n }, { id: 3n, qty: 33n }]), anyOrder({ id: 2n, qty: 22n }, { id: 3n, qty: 33n })),
    items(d, '1:1:one:11', '2:1:two:22', '3:2:three:33'), sql('DELETE FROM confm_parts'), call('removeItems', { ids: [1n, 99n] }, wrote(1)), call('removeItemsBack', { ids: [2n, 3n] }, anyOrder({ id: 2n, name: 'two' }, { id: 3n, name: 'three' })), items(d),
  ] },
  { id: '値が変わらない更新の件数', item: 1, detail: '件数', steps: () => [call('setQty', { id: 1n, qty: 10n }, wrote(1))] },
];

/** 件数が宣言と違う時の失敗。 */
const COUNTS: readonly Case[] = [
  { id: '書いた行を読み戻せない作成', verifies: '@verifies FR-104', item: 3, detail: '0 行', on: ['mysql'], steps: () => [call('createDroppedBack', { id: 1n, label: 'x' }, fails({})), call('itemsByGrp', { grp: 2n }, rows(ITEM3))] },
  { id: '行を返さなければ 0 件の要約', verifies: '@verifies FR-102', item: 3, detail: '0 件の要約', on: ['postgres', 'sqlite'], steps: () => [call('createDropped', { id: 1n, label: 'x' }, wrote(0))] },
];

const ok = call('itemsByGrp', { grp: 2n }, rows(ITEM3));
/** 制約の違反と文法の誤り。失敗する事と、その後の文が動く事。 */
const failure = (id: string, detail: string, entry: string, input: (d: Dialect) => Parameters<typeof call>[1]): Case => ({
  id, item: 3, detail: `失敗の後の文（${detail}）`, verifies: '@verifies FR-401, FR-403', steps: (d) => [call(entry, input(d), fails({})), ok, items(d, ...I)],
});
const FAILURES: readonly Case[] = [
  failure('主キーの重複', '一意', 'createItem', () => ({ ...NEW, id: 1n })),
  failure('一意の列の重複', '一意', 'createItem', () => ({ ...NEW, name: 'one' })),
  failure('一意の列の重複（行を返す作成）', '一意', 'createItemBack', () => ({ ...NEW, name: 'one' })),
  failure('まとめて作る 2 行目の重複', '一意', 'createItems', (d) => batch(d, [NEW, { ...NEW, id: 8n, name: 'one' }])),
  failure('親の無い子', '外部キー', 'createPart', () => ({ id: 1n, item_id: 99n, label: 'x' })),
  failure('子のある親の削除', '外部キー', 'removeItem', () => ({ id: 1n })),
  failure('NOT NULL の列に NULL', 'NOT NULL', 'createItem', () => ({ ...NEW, qty: null })),
  failure('CHECK の違反', 'CHECK', 'createItem', () => ({ ...NEW, qty: -1n })),
  failure('CHECK の違反（更新）', 'CHECK', 'setQty', () => ({ id: 1n, qty: -1n })),
  failure('文法の誤り', '文法', 'brokenOrder', () => ({})),
  { id: '宣言と違う型の列', item: 3, detail: '型違い', steps: () => [call('wrongType', {}, fails({ code: 'TYPE_MISMATCH' })), ok] },
];

const NO_SYNC_TX = { 'ts/sqlite': '同期の入口に、ライブラリのトランザクションの口が無い' } as const;
/** トランザクション。 */
const TRANSACTIONS: readonly Case[] = [
  { id: '確定', verifies: '@verifies FR-303', item: 4, detail: '確定・取り消し', steps: (d) => [tx([call('createItem', NEW, wrote(1)), call('setQtyBack', { id: 9n, qty: 91n }, one({ id: 9n, qty: 91n }))]), items(d, ...I, '9:9:nine:91')] },
  { id: '取り消し', verifies: '@verifies FR-303', item: 4, detail: '確定・取り消し', steps: (d) => [tx([call('createItem', NEW, wrote(1)), call('itemById', { id: 9n }, one(NEW))], 'rollback'), items(d, ...I)] },
  { id: '入れ子は外側に合流する', verifies: '@verifies FR-304', item: 4, detail: '入れ子', except: NO_SYNC_TX, steps: (d) => [tx([call('createItem', NEW, wrote(1)), tx([call('setQty', { id: 9n, qty: 91n }, wrote(1))])]), items(d, ...I, '9:9:nine:91'), tx([tx([call('setQty', { id: 9n, qty: 92n }, wrote(1))]), call('itemById', { id: 9n }, one({ ...NEW, qty: 92n }))], 'rollback'), items(d, ...I, '9:9:nine:91')] },
  { id: '本体の中の失敗を外に出すと取り消す', verifies: '@verifies FR-303', item: 4, detail: '確定・取り消し', steps: (d) => [{ do: 'tx', end: 'commit', steps: [call('createItem', NEW, wrote(1)), { do: 'call', entry: 'createItem', input: { ...NEW, id: 8n, name: 'one' }, expect: fails({}) }], expect: fails({}) }, items(d, ...I), ok] },
  { id: '型違いの読み取りの後に確定', item: 4, detail: '読みかけの後の確定', on: ['mysql', 'sqlite', 'postgres'], steps: (d) => [tx([call('createItem', NEW, wrote(1)), call('wrongType', {}, fails({ code: 'TYPE_MISMATCH' })), call('itemById', { id: 9n }, one(NEW))]), items(d, ...I, '9:9:nine:90')] },
  { id: '同じトランザクションの中で同時に呼ぶ', verifies: '@verifies FR-301', item: 4, detail: '同時の文', except: { php: '1 つの処理の中で同時に流せない', 'ts/sqlite': '同期なので、同時に流せない' }, steps: (d) => [tx([{ do: 'together', calls: [1n, 2n, 3n].map((id) => ({ entry: 'itemById', input: { id }, expect: one([ITEM1, ITEM2, ITEM3][Number(id) - 1]) })) }, call('createItem', NEW, wrote(1))]), items(d, ...I, '9:9:nine:90')] },
  { id: '終わった後の文を断る', verifies: '@verifies FR-302', item: 4, detail: '終わった後の文', except: NO_SYNC_TX, steps: (d) => [tx([call('createItem', NEW, wrote(1))]), { do: 'after', entry: 'createItem', input: { ...NEW, id: 8n, name: 'eight' }, expect: fails({ message: 'settled' }) }, items(d, ...I, '9:9:nine:90')] },
];

/** 接続が 1 本の pool で、親子孫と、失敗の後の文が止まらずに動く。 */
const POOL: readonly Case[] = [
  { id: '上限 1 の pool', verifies: '@verifies FR-505', item: 5, detail: '上限 1', on: ['postgres', 'mysql'], maxPool: 1, except: { php: 'pool が無い（接続は 1 本）' }, steps: () => [
    call('itemsWithParts', {}, rows(TREE1, TREE2, TREE3)), call('createItem', { ...NEW, id: 1n }, fails({})), call('itemsWithParts', {}, rows(TREE1, TREE2, TREE3)),
    tx([call('itemsWithParts', {}, rows(TREE1, TREE2, TREE3)), call('createItem', NEW, wrote(1))]), call('itemById', { id: 9n }, one(NEW)),
  ] },
];

const knownFor = (t: TypeRow, use: keyof Known): Pick<Case, 'known'> => (t.known?.[use] === undefined ? {} : { known: t.known[use] });
/** 書いた値を DB が文字にする式。BIT は、数にしてから文字にする。SQLite の REAL は、文字にした時の桁が版で違うので、型だけを見る。 */
const storedAs = (d: Dialect, t: TypeRow): string =>
  d === 'sqlite' && t.declared === 'REAL' ? `typeof(${t.name})` : t.ddl === 'CHAR(3)' && d === 'postgres' ? `RTRIM(CAST(${t.name} AS TEXT))` : text(d, t.ddl.startsWith('BIT') ? `${t.name}+0` : t.name);
const storedText = (d: Dialect, t: TypeRow, s: Sample | null): string | null => (d === 'sqlite' && t.declared === 'REAL' ? (s === null ? 'null' : 'real') : s === null ? null : textOf(s));
/** `t` の列に値を書く行と、その入口の名前。別にする型は、その列だけの入口を使う。 */
const wideRow = (d: Dialect, t: TypeRow, id: bigint, value: Value): Record<string, Value> =>
  ({ id, k: 100n, ...Object.fromEntries((isApart(t) ? [t] : typesOf(d).filter((x) => !x.declared.endsWith('[]') && !isApart(x))).map((x) => [x.name, x === t ? value : null])) });
const entryOf = (t: TypeRow, way: string): string => (isApart(t) ? `${way}_${t.name}` : way);
const withoutK = (w: Readonly<Record<string, Value>>): Record<string, Value> => Object.fromEntries(Object.entries(w).filter(([column]) => column !== 'k'));

/** 型ごとの読み・書き・検索・親子のキー。 */
const valueCases = (d: Dialect): Case[] => typesOf(d).flatMap((t): Case[] => {
  const array = t.declared.endsWith('[]');
  const cell = (v: Value): Expect => rows({ [t.name]: v });
  const reading = (s: (typeof t.samples)[number], k: number): Step =>
    call(`read_${t.name}`, { k: BigInt(k) }, s.perLang === undefined ? cell(s.want) : { perLang: Object.fromEntries(Object.entries(s.perLang).map(([l, v]) => [l, [{ [t.name]: v }]])) as never });
  const name = t.ddl;
  const same = t.samples.filter((s) => s.perLang === undefined);
  const apart = isApart(t);
  const stored = (id: bigint, s: Sample | null): Step => query(`SELECT ${storedAs(d, t)} AS v FROM confm_values WHERE id = ${id}`, [{ v: storedText(d, t, s) }]);
  const base = { verifies: '@verifies FR-201', item: 2, detail: t.declared, on: [d] } as const;
  return [
    { ...base, ...knownFor(t, 'read'), id: `${name} を読む`, steps: () => [...t.samples.map((s, i) => reading(s, i + 1)), call(`read_${t.name}`, { k: 0n }, cell(null))] },
    ...(array ? [] : [{ ...base, ...knownFor(t, 'write'), id: `${name} に書く`, steps: () => [
      ...same.flatMap((s, i) => [
        call(`write_${t.name}`, { [t.name]: s.want, id: 0n }, wrote(1)), stored(0n, s),
        ...(apart ? [call(entryOf(t, 'tripCreate'), wideRow(d, t, 100n + BigInt(i), s.want), wrote(1)), stored(100n + BigInt(i), s)] : [call(`read_${t.name}`, { k: 0n }, cell(s.want))]),
      ]),
      call(`write_${t.name}`, { [t.name]: null, id: 0n }, wrote(1)), stored(0n, null),
    ] } as Case]),
    ...(apart ? [{ ...base, ...knownFor(t, 'list'), id: `${name} を一覧で書く`, steps: () => {
      const lines = (from: number): Record<string, Value>[] => [...same, null].map((_, i, all) => wideRow(d, t, 100n + BigInt(i), all[(i + from) % all.length]?.want ?? null));
      const seen = (from: number): Step[] => [...same, null].map((_, i, all) => stored(100n + BigInt(i), all[(i + from) % all.length]));
      const [n, changed] = [same.length + 1, d === 'mysql' ? 2 : 1];
      return [
        call(entryOf(t, 'tripCreateMany'), batch(d, lines(0)), wrote(n)), ...seen(0), call(entryOf(t, 'tripUpdateMany'), batch(d, lines(1).map(withoutK)), wrote(n)), ...seen(1), call(entryOf(t, 'tripPutMany'), batch(d, lines(0)), wrote(n * changed)), ...seen(0),
      ];
    } } as Case] : []),
    ...(['JSON', 'JSON[]'].includes(t.ddl) || array || same.length === 0 || (d === 'mysql' && t.ddl === 'FLOAT') ? [] : [{ ...base, ...knownFor(t, 'find'), id: `${name} で探す`, steps: () => [
      call(`find_${t.name}`, { [t.name]: same[0].want }, rows({ k: 1n })), call(`among_${t.name}`, { list: same.slice(0, 2).map((s) => s.want) }, rows(...same.slice(0, 2).map((_, i) => ({ k: BigInt(i + 1) })))), call(`among_${t.name}`, { list: [] }, rows()),
    ] } as Case]),
  ];
});
const keyCases = (d: Dialect): Case[] => KEY_TYPES[d].map((name): Case => {
  const t = typesOf(d).find((x) => x.name === name)!;
  return { id: `${t.ddl} の列でつなぐ親子`, verifies: '@verifies FR-202', item: 2, detail: `キー ${t.declared}`, on: [d], steps: () => [call(`tree_${name}`, {}, rows(...t.samples.slice(0, 2).map((s, i) => ({ id: BigInt(i + 1), [name]: s.want, children: [{ id: BigInt(i + 1), [name]: s.want }] }))))] };
});

const INT64_ONLY = '引数の型が 64 bit の整数で、渡せない';
const beyondInt64 = (v: bigint): boolean => v !== BigInt.asIntN(64, v);
/** 列には入るが、宣言した型では読めない値。表の定数で入れて読むと失敗し、書く時は、どの書き方でも同じ値が入る。 */
const unreadableCases = (d: Dialect): Case[] => typesOf(d).flatMap((t): Case[] => {
  if (t.unreadable.length === 0) return [];
  const kept = (id: bigint, v: string): Step => query(`SELECT ${text(d, t.name)} AS v FROM confm_values WHERE id = ${id}`, [{ v }]);
  const writing = (id: string, lits: readonly string[], use: keyof Known, except?: Case['except']): Case => ({
    id: `${t.ddl} を ${t.declared} と宣言した列に${id}を書く`, verifies: '@verifies FR-201', item: 2, detail: t.declared, on: [d], ...knownFor(t, use), ...(except === undefined ? {} : { except }),
    steps: () => lits.flatMap((lit, i) => {
      const at = 100n + 10n * BigInt(i);
      const wide = (id: bigint, value: Value): Record<string, Value> => wideRow(d, t, id, value);
      const [v, w] = [BigInt(lit), 1n];
      return [
        call('tripCreate', wide(at, v), wrote(1)), kept(at, lit), call('tripUpdate', { id: at, [t.name]: w }, wrote(1)), kept(at, '1'), call('tripUpdate', { id: at, [t.name]: v }, wrote(1)), kept(at, lit),
        call('tripCreateMany', batch(d, [wide(at + 1n, v), wide(at + 2n, null)]), wrote(2)), kept(at + 1n, lit), call('tripUpdateMany', batch(d, [withoutK(wide(at + 1n, w)), withoutK(wide(at + 2n, v))]), wrote(2)), kept(at + 1n, '1'), kept(at + 2n, lit),
        call('tripPut', wide(at + 1n, v), wrote(d === 'mysql' ? 2 : 1)), kept(at + 1n, lit), call('tripPutMany', batch(d, [wide(at + 3n, v), wide(at + 1n, w)]), wrote(d === 'mysql' ? 3 : 2)), kept(at + 3n, lit), kept(at + 1n, '1'),
      ];
    }),
  });
  const lits = t.unreadable.map((u) => u.lit);
  const [large, small] = [true, false].map((want) => lits.filter((lit) => beyondInt64(BigInt(lit)) === want));
  return [
    { id: `${t.ddl} を ${t.declared} と宣言した列の、読めない値`, verifies: '@verifies FR-201', item: 2, detail: t.declared, on: [d], steps: () => t.unreadable.flatMap(({ lit, code }) => [sql(`UPDATE confm_values SET ${t.name} = ${lit} WHERE id = 0`), call(`read_${t.name}`, { k: 0n }, fails({ code }))]) },
    ...(small.length === 0 ? [] : [writing('、64 bit に入る整数', small, 'within64')]),
    ...(large.length === 0 ? [] : [writing('、64 bit に入らない整数', large, 'beyond64', { go: INT64_ONLY, rust: INT64_ONLY, php: INT64_ONLY })]),
  ];
});

/** 書いた値を読み戻す。全部の型の値を 1 行ずつ並べた表を、書き方ごとに 1 回書いて、1 回読む。最後の行は全部 NULL。 */
type Wide = { readonly [column: string]: Value };
const tripCases = (d: Dialect): Case[] => {
  const types = typesOf(d).filter((t) => !t.declared.endsWith('[]') && !isApart(t));
  // 言語で値が違うと決めた値は、読むだけ。
  const pairs = types.map((t) => [...t.samples.filter((s) => s.perLang === undefined).map((s) => ({ give: s.want, want: s.want })), ...t.writes.flatMap(({ give, want }) => (want === undefined ? [] : [{ give, want }]))]);
  const count = Math.max(...pairs.map((p) => p.length)) + 1;
  const line = (i: number, side: 'give' | 'want'): Wide => Object.fromEntries(types.map((t, j) => [t.name, pairs[j][i]?.[side] ?? null]));
  const ids = Array.from({ length: count }, (_, i) => ({ id: 100n + BigInt(i), k: 100n }));
  const given = ids.map((id, i): Wide => ({ ...id, ...line(i, 'give') }));
  const other = ids.map((id, i): Wide => ({ ...id, ...line((i + 1) % count, 'give') }));
  const blank = ids.map((id): Wide => ({ ...id, ...line(count, 'give') }));
  const read = call('tripRead', { k: 100n }, rows(...ids.map(({ id }, i) => ({ id, ...line(i, 'want') }))));

  const written = (fresh: number, changed: number): Expect => wrote(d === 'mysql' ? fresh + 2 * changed : fresh + changed);
  const half = Math.floor(count / 2);
  const trip = (way: string, steps: readonly Step[]): Case => ({ id: `値の往復: ${way}`, verifies: '@verifies FR-201', item: 2, detail: `値の往復 ${way}`, on: [d], steps: () => [...steps, read] });

  // 行を返す書き込みは、書いた後の値を返す。
  const written1 = (i: number): Wide => ({ id: ids[i].id, ...line(i, 'want') });
  const backs = given.map((_, i) => written1(i));
  const back = (way: string, steps: readonly Step[]): Case => ({ id: `行を返す書き込み: ${way}`, verifies: '@verifies FR-201', item: 2, detail: '行を返す書き込み', on: [d], steps: () => [...steps, read] });
  const names = new Set(['id', 'k', ...plainOf(d).map((t) => t.name)]);
  const shown = (w: Wide): Wide => Object.fromEntries(Object.entries(w).filter(([column]) => names.has(column)));
  const backCases: Case[] = [
    back('create', given.map((r, i) => call('tripCreateBack', r, row(backs[i])))),
    back('createMany', [call('tripCreateManyBack', batch(d, given), anyOrder(...backs))]),
    back('updateMany', [call('tripCreateMany', batch(d, other), wrote(count)), call('tripUpdateManyBack', batch(d, given.map(withoutK)), anyOrder(...backs))]),
    back('upsert（一覧）', [call('tripCreateMany', batch(d, other), wrote(count)), call('tripPutManyBack', batch(d, given), anyOrder(...backs))]),
  ];
  return [
    trip('create', given.map((r) => call('tripCreate', r, wrote(1)))),
    trip('createMany（1 件）', given.map((r) => call('tripCreateMany', batch(d, [r]), wrote(1)))),
    trip('createMany', [call('tripCreateMany', batch(d, given), wrote(count))]),
    trip('update', [call('tripCreateMany', batch(d, blank), wrote(count)), ...given.map((r) => call('tripUpdate', withoutK(r), wrote(1)))]),
    trip('updateMany', [call('tripCreateMany', batch(d, other), wrote(count)), call('tripUpdateMany', batch(d, given.map(withoutK)), wrote(count))]),
    trip('upsert', [...other.map((r) => call('tripPut', r, wrote(1))), ...given.map((r) => call('tripPut', r, written(0, 1)))]),
    trip('upsert（一覧）', [call('tripPutMany', batch(d, other.slice(0, half)), wrote(half)), call('tripPutMany', batch(d, given), written(count - half, half))]),
    ...backCases,
    { id: '自分で書いた SQL で、全部の型を書いて読む', verifies: '@verifies FR-201', item: 2, detail: '自分で書いた SQL', on: [d], steps: () => [...given.map((r) => call('handValuesInsert', shown(r), wrote(1))), call('handValues', { k: 100n }, rows(...backs.map(shown)))] },
    ...(d === 'postgres' ? [] : [{ id: '一括の行に欄が無い', verifies: '@verifies FR-201', item: 2, detail: '欄の欠け', on: [d], steps: () => [
      call('tripCreateMany', { rows: types.slice(0, count).map((t, i) => ({ ...ids[i % count], id: 100n + BigInt(i), [t.name]: pairs[i][0].give })) }, wrote(Math.min(count, types.length))),
      call('tripRead', { k: 100n }, rows(...types.slice(0, count).map((t, i) => ({ id: 100n + BigInt(i), ...line(count, 'want'), [t.name]: pairs[i][0].want })))),
    ] } as Case]),
  ];
};
/** 範囲の外の値は、どの書き方でも失敗し、行は変わらない。 */
const refusedCases = (d: Dialect): Case[] => typesOf(d).flatMap((t): Case[] => {
  const refused = t.writes.flatMap((w) => (w.want === undefined ? [w.give] : []));
  if (refused.length === 0) return [];
  const failing = (entry: string, input: Input): Step => call(entry, input, fails({}));
  return [{ id: `${t.ddl} に、書けない値を書く`, verifies: '@verifies FR-201', item: 2, detail: t.declared, on: [d], ...knownFor(t, 'refuse'), steps: () => [
    ...refused.flatMap((v) => {
      const [first, second] = [wideRow(d, t, 100n, null), wideRow(d, t, 101n, v)];
      return [
        failing(entryOf(t, 'tripCreate'), second), failing(entryOf(t, 'tripPut'), second), failing(`write_${t.name}`, { [t.name]: v, id: 0n }), failing(entryOf(t, 'tripCreateMany'), batch(d, [first, second])), failing(entryOf(t, 'tripPutMany'), batch(d, [first, second])),
        failing(entryOf(t, 'tripUpdateMany'), batch(d, [withoutK({ ...second, id: 0n })])),
      ];
    }),
    call('tripRead', { k: 100n }, rows()), query(`SELECT ${storedAs(d, t)} AS v FROM confm_values WHERE id = 0`, [{ v: storedText(d, t, null) }]),
  ] }];
});

/** 比べる条件: 1 つの入口に、どれも SKIP できる条件を並べ、1 つずつ値を渡す。何も渡さなければ、全部の行。 */
const compareCases = (d: Dialect): Case[] => {
  const most = Math.max(...typesOf(d).map((t) => t.samples.length));
  const ks = (found: readonly number[]): Expect => rows(...found.map((k) => ({ k: BigInt(k) })));
  const every = Array.from({ length: most + 1 }, (_, k) => k);
  return [
    ...comparedOf(d).map((t): Case => {
      const rank = rankOf(t);
      const cells = t.samples.map((s, i) => ({ k: i + 1, want: s.want }));
      // MySQL の FLOAT は、2 進で正確に表せる値だけが、元の値と等しい。
      const bounds = sameOf(t).map((s) => s.want).filter((v) => t.ddl !== 'FLOAT' || Math.fround(Number(v)) === Number(v));
      const order = (a: Value, b: Value): number => { const [x, y] = [rank!(a), rank!(b)]; return x < y ? -1 : x > y ? 1 : 0; };
      const sorted = rank === undefined ? [...bounds] : [...bounds].sort(order);
      const bound = sorted[Math.floor((sorted.length - 1) / 2)];
      const differs = (v: Value): boolean => (rank === undefined ? v !== bound : order(v, bound) !== 0);
      const where = (test: (v: Value) => boolean): Expect => ks(cells.filter((c) => test(c.want)).map((c) => c.k));
      const skip = (input: Input, expect: Expect): Step => call(`skip_${t.name}`, input, expect);
      const word = bounds.map(String).find((s) => /^[A-Za-z]/.test(s))?.[0];
      return { id: `${t.ddl} を比べる`, verifies: '@verifies FR-201', item: 2, detail: '比べる条件', on: [d], ...knownFor(t, 'find'), steps: () => [
        skip({}, ks(every)), skip({ ne: bound }, where(differs)), skip({ among: [bound] }, where((v) => !differs(v))), skip({ ne: bound, among: bounds.slice(0, 2) }, where((v) => differs(v) && bounds.slice(0, 2).some((b) => (rank === undefined ? v === b : order(v, b) === 0)))),
        ...(rank === undefined ? [] : [
          skip({ lt: bound }, where((v) => order(v, bound) < 0)), skip({ le: bound }, where((v) => order(v, bound) <= 0)), skip({ gt: bound }, where((v) => order(v, bound) > 0)), skip({ ge: bound }, where((v) => order(v, bound) >= 0)),
          skip({ ge: sorted[0], lt: bound }, where((v) => order(v, sorted[0]) >= 0 && order(v, bound) < 0)),
          call(`after_${t.name}`, { above: sorted[0] }, ks(cells.filter((c) => order(c.want, sorted[0]) > 0).sort((a, b) => order(a.want, b.want) || a.k - b.k).map((c) => c.k))),
        ]),
        ...(isText(t) && word !== undefined ? [skip({ like: `${word}%` }, where((v) => String(v).startsWith(word)))] : []),
      ] };
    }),
    { id: '全部の列が NULL の行', verifies: '@verifies FR-201', item: 2, detail: '比べる条件', on: [d], steps: () => [call('valuesAllNull', {}, ks([0]))] },
  ];
};

/** `NOT NULL` と宣言した列: 読む・書く値の型が、NULL の無い形になる。 */
const requiredCases = (d: Dialect): Case[] => {
  const types = plainOf(d);
  const count = Math.max(...types.map((t) => sameOf(t).length));
  const cells = (i: number): Record<string, Value> => Object.fromEntries(types.map((t) => [`n_${t.name}`, sameOf(t)[i % sameOf(t).length].want]));
  const line = (i: number, from = i): Record<string, Value> => ({ id: BigInt(i + 1), k: 1n, ...cells(from) });
  const all = Array.from({ length: count }, (_, i) => i);
  const given = all.map((i) => line(i));
  const turned = all.map((i) => line(i, i + 1));
  const read = (lines: readonly Record<string, Value>[]): Step => call('needRead', { k: 1n }, rows(...lines.map(withoutK)));
  const base = { verifies: '@verifies FR-201', item: 2, detail: 'NOT NULL の列', on: [d] } as const;
  const lists = arraysOf(d);
  return [
    { ...base, id: 'NOT NULL の列: create', steps: () => [...given.map((r) => call('needCreate', r, wrote(1))), read(given)] },
    { ...base, id: 'NOT NULL の列: 行を返す create', steps: () => [...given.map((r) => call('needCreateBack', r, row(withoutK(r)))), read(given)] },
    { ...base, id: 'NOT NULL の列: createMany', steps: () => [call('needCreateMany', batch(d, given), wrote(count)), read(given)] },
    { ...base, id: 'NOT NULL の列: updateMany', steps: () => [call('needCreateMany', batch(d, turned), wrote(count)), call('needUpdateMany', batch(d, given.map(withoutK)), wrote(count)), read(given)] },
    { ...base, id: 'NOT NULL の列: upsert（一覧）', steps: () => [call('needCreateMany', batch(d, turned), wrote(count)), call('needPutMany', batch(d, given), wrote(d === 'mysql' ? 2 * count : count)), read(given)] },
    ...(lists.length === 0 ? [] : [{ ...base, id: 'NOT NULL の列: 配列を読む', steps: () => [
      call('needLists', {}, rows(...[0, 1].map((i) => ({ id: BigInt(i + 1), ...Object.fromEntries(lists.map((t) => [`n_${t.name}`, t.samples[i].want])) })))),
    ] }]),
  ];
};

/** 一意の列をキーにした upsert と更新。`k` の値で、どの行に書いたかを見る。 */
const uniqueCases = (d: Dialect): Case[] => uniqueOf(d).map((t): Case => {
  const [a, b] = sameOf(t).map((s) => s.want);
  const keys = b === undefined ? [a] : [a, b];
  const batched = (from: bigint): Input => batch(d, keys.map((v, i) => ({ [t.name]: v, k: from + BigInt(i) })));
  const saved = (from: bigint): Step => query(`SELECT ${text(d, 'k')} AS v FROM confm_uniques ORDER BY k`, keys.map((_, i) => ({ v: String(from + BigInt(i)) })));
  return { id: `${t.ddl} の一意の列をキーにして書く`, verifies: '@verifies FR-201', item: 2, detail: '一意の列のキー', on: [d], ...knownFor(t, 'find'), steps: () => [
    call(`putBy_${t.name}`, { [t.name]: a, k: 1n }, wrote(1)), call(`putBy_${t.name}`, { [t.name]: a, k: 2n }, wrote(d === 'mysql' ? 2 : 1)),
    call(`putManyBy_${t.name}`, batched(3n), wrote(keys.length + (d === 'mysql' ? 1 : 0))), saved(3n), call(`moveBy_${t.name}`, batched(5n), wrote(keys.length)), saved(5n),
  ] };
});

/** セッションの timezone が UTC でない時。 */
const TIMEZONES: readonly Case[] = [
  { id: 'TIMESTAMP（+09:00 のセッション）', item: 2, detail: '時間帯', on: ['mysql'], steps: () => [tx([
    sql("SET time_zone = '+09:00'"), call('write_ts', { ts: '2026-06-01 04:30:00', id: 0n }, wrote(1)), call('read_ts', { k: 0n }, rows({ ts: '2026-06-01 04:30:00' })),
    query('SELECT CAST(UNIX_TIMESTAMP(ts) AS CHAR) AS v FROM confm_values WHERE id = 0', [{ v: '1780255800' }]), sql('SET time_zone = DEFAULT'),
  ])] },
  { id: 'TIMESTAMPTZ（+09:00 のセッション）', item: 2, detail: '時間帯', on: ['postgres'], steps: () => [tx([
    sql("SET LOCAL TIME ZONE 'Asia/Tokyo'"), call('write_tz', { tz: '2026-06-01 04:30:00+09', id: 0n }, wrote(1)), call('read_tz', { k: 0n }, rows({ tz: '2026-06-01 04:30:00+09' })),
    query('SELECT CAST(CAST(EXTRACT(EPOCH FROM tz) AS BIGINT) AS TEXT) AS v FROM confm_values WHERE id = 0', [{ v: '1780255800' }]),
  ])] },
];

/** トランザクションの外の書き込み。SQL も BEGIN も流れず、行は変わらない。 */
const OUTSIDE_FAILURE = fails({ message: 'requires a transaction' });
const outside = (entry: string, input: Input): Step => ({ do: 'call', entry, input, expect: OUTSIDE_FAILURE, outside: true });
const OUTSIDE: readonly Case[] = [
  { id: 'トランザクションの外の書き込みを断る', item: 4, detail: '外の書き込み', steps: (d) => [{ do: 'watch', sees: [], steps: [
    outside('createItem', NEW), outside('createItemBack', NEW), outside('putItem', { ...ITEM1, qty: 99n }), outside('putItemBack', { ...ITEM1, qty: 99n }), outside('keepItem', NEW), outside('keepItemBack', NEW),
    outside('createItems', batch(d, [NEW])), outside('createItemsBack', batch(d, [NEW])), outside('putItems', batch(d, [{ ...ITEM1, qty: 99n }])), outside('updateItems', batch(d, [{ id: 1n, qty: 11n }])),
    outside('updateItemsBack', batch(d, [{ id: 1n, qty: 11n }])), outside('removeItems', { ids: [3n] }), outside('removeItemsBack', { ids: [3n] }), outside('setQty', { id: 1n, qty: 11n }), outside('setQtyBack', { id: 1n, qty: 11n }),
    outside('setGrpQtyBack', { grp: 1n, qty: 5n }), outside('removeItem', { id: 3n }), outside('removeItemBack', { id: 3n }), outside('removeGrpBack', { grp: 2n }),
  ] }, items(d, ...I)] },
  { id: 'トランザクションの後の書き込みを断る', item: 4, detail: '外の書き込み', steps: (d) => [tx([call('createItem', NEW, wrote(1))]), outside('setQty', { id: 9n, qty: 91n }), items(d, ...I, '9:9:nine:90')] },
];

/** 書き込みを、1 つずつトランザクションに入れる。 */
function inTransactions(steps: readonly Step[], writes: ReadonlyMap<string, string | undefined>): readonly Step[] {
  return steps.map((s): Step => {
    if (s.do === 'watch') return { ...s, steps: inTransactions(s.steps, writes) };
    if (s.do !== 'call' || s.outside === true || !writes.has(s.entry)) return s;
    return tx([s], 'commit', 'fails' in s.expect ? fails({}) : undefined, writes.get(s.entry));
  });
}
const WRITES_OF = Object.fromEntries(DIALECTS.map((d) => [d, writesOf(d)])) as Record<Dialect, ReturnType<typeof writesOf>>;

/** 全部の手順。 */
export const CASES: readonly Case[] = ([
  ...SHAPES, ...SHARED, ...DOUBLED, ...BESIDE, ...LINK_CASES, ...NAME_CASES, ...EMPTY, ...WRITES, ...DIALECTS.flatMap((d) => [...valueCases(d), ...unreadableCases(d), ...tripCases(d), ...refusedCases(d), ...compareCases(d), ...requiredCases(d), ...uniqueCases(d), ...keyCases(d)]), ...TIMEZONES, ...COUNTS, ...FAILURES, ...TRANSACTIONS, ...OUTSIDE, ...POOL, ...CONNECTIONS, ...VECTORS,
] as readonly Case[]).map((c) => ({ ...c, steps: (d) => inTransactions(c.steps(d), WRITES_OF[d]) }));
