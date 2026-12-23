/** 表の手順と期待値。型ごとの値は `values.ts` から作る。 */
import { CONNECTIONS } from './route-cases';
import { writesOf } from './declare';
import { LINK_CASES } from './keys';
import { textOf, typesOf, KEY_TYPES } from './values';
import { VECTORS } from './vectors';
import {
  anyOrder, batch, call, DIALECTS, fails, NONE, one, query, row, rows, sql, tx, value, wrote,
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

/** 型ごとの読み・書き・検索・親子のキー。 */
const valueCases = (d: Dialect): Case[] => typesOf(d).flatMap((t): Case[] => {
  const array = t.declared.endsWith('[]');
  const cell = (v: Value): Expect => rows({ [t.name]: v });
  const reading = (s: (typeof t.samples)[number], k: number): Step =>
    call(`read_${t.name}`, { k: BigInt(k) }, s.perLang === undefined ? cell(s.want) : { perLang: Object.fromEntries(Object.entries(s.perLang).map(([l, v]) => [l, [{ [t.name]: v }]])) as never });
  const name = `${t.ddl}`;
  const same = t.samples.filter((s) => s.perLang === undefined);
  return [
    { id: `${name} を読む`, verifies: '@verifies FR-201', item: 2, detail: t.declared, on: [d], steps: () => [...t.samples.map((s, i) => reading(s, i + 1)), call(`read_${t.name}`, { k: 0n }, cell(null))] },
    ...(array ? [] : [{ id: `${name} に書く`, verifies: '@verifies FR-201', item: 2, detail: t.declared, on: [d], steps: () => [
      ...same.flatMap((s) => [call(`write_${t.name}`, { [t.name]: s.want, id: 0n }, wrote(1)), query(`SELECT ${d === 'postgres' && t.name === 'ch' ? 'RTRIM(CAST(ch AS TEXT))' : text(d, t.name)} AS v FROM confm_values WHERE id = 0`, [{ v: textOf(s) }]), call(`read_${t.name}`, { k: 0n }, cell(s.want))]),
      call(`write_${t.name}`, { [t.name]: null, id: 0n }, wrote(1)), query(`SELECT ${text(d, t.name)} AS v FROM confm_values WHERE id = 0`, [{ v: null }]),
    ] } as Case]),
    ...(['JSON', 'JSON[]'].includes(t.ddl) || array || (d === 'mysql' && t.ddl === 'FLOAT') ? [] : [{ id: `${name} で探す`, verifies: '@verifies FR-201', item: 2, detail: t.declared, on: [d], steps: () => [
      call(`find_${t.name}`, { [t.name]: same[0].want }, rows({ k: 1n })), call(`among_${t.name}`, { list: same.slice(0, 2).map((s) => s.want) }, rows(...same.slice(0, 2).map((_, i) => ({ k: BigInt(i + 1) })))), call(`among_${t.name}`, { list: [] }, rows()),
    ] } as Case]),
  ];
});
const keyCases = (d: Dialect): Case[] => KEY_TYPES[d].map((name): Case => {
  const t = typesOf(d).find((x) => x.name === name)!;
  return { id: `${t.ddl} の列でつなぐ親子`, verifies: '@verifies FR-202', item: 2, detail: `キー ${t.declared}`, on: [d], steps: () => [call(`tree_${name}`, {}, rows(...t.samples.slice(0, 2).map((s, i) => ({ id: BigInt(i + 1), [name]: s.want, children: [{ id: BigInt(i + 1), [name]: s.want }] }))))] };
});

/** セッションの timezone が UTC でない時。 */
const TIMEZONES: readonly Case[] = [
  { id: 'TIMESTAMP（+09:00 のセッション）', item: 2, detail: '時間帯', on: ['mysql'], steps: () => [tx([
    sql("SET time_zone = '+09:00'"), call('write_ts', { ts: '2026-06-01 04:30:00', id: 0n }, wrote(1)), call('read_ts', { k: 0n }, rows({ ts: '2026-06-01 04:30:00' })),
    query('SELECT CAST(UNIX_TIMESTAMP(ts) AS CHAR) AS v FROM confm_values WHERE id = 0', [{ v: '1780255800' }]), sql('SET time_zone = DEFAULT'),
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
  ...SHAPES, ...SHARED, ...DOUBLED, ...LINK_CASES, ...WRITES, ...DIALECTS.flatMap((d) => [...valueCases(d), ...keyCases(d)]), ...TIMEZONES, ...COUNTS, ...FAILURES, ...TRANSACTIONS, ...OUTSIDE, ...POOL, ...CONNECTIONS, ...VECTORS,
] as readonly Case[]).map((c) => ({ ...c, steps: (d) => inTransactions(c.steps(d), WRITES_OF[d]) }));
