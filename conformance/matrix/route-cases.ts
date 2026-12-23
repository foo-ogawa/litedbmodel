/** 文の行き先（読み書きの振り分け・名前付きの DB・手で書いた入口）、middleware、利用者が開いた接続。 */
import { call, fails, NO_WRITE_CHECK, NONE, one, ownTx, query, row, rows, tx, wrote, type Case, type Dialect, type Except, type Step } from './model';
import { landed, resetSites, summary } from './routes';

/** SQLite で、文ごとに接続を選ぶ口が無い言語。 */
const ONE_SQLITE: Except = { 'ts/sqlite': '同期の入口は、渡した 1 つの接続だけを使う', 'rust/sqlite': 'SQLite の driver は thread をまたげず、pool に入れられない' };
const routed = (id: string, detail: string, steps: (d: Dialect) => readonly Step[], on?: readonly Dialect[], except: Except = {}): Case =>
  ({ id, item: 6, detail, routes: true, except: { ...ONE_SQLITE, ...except }, ...(on === undefined ? {} : { on }), steps: (d) => [...resetSites(d), ...steps(d)] });
const at = (site: string) => ({ id: 0n, name: site });
/** トランザクションの外で呼ぶ、断られる書き込み。 */
const outside = (entry: string): Step => ({ do: 'call', entry, input: { id: 1n, name: 'a' }, expect: fails({ message: 'requires a transaction' }), outside: true });

const ROUTES: readonly Case[] = [
  routed('読み取りは読み取り用、書き込みは書き込み用', '読み書きの振り分け', (d) => [
    call('routeById', { id: 0n }, one(at('dr'))), call('createRoute', { id: 1n, name: 'a' }, wrote(1)), call('createRouteBack', { id: 2n, name: 'b' }, row({ id: 2n, name: 'b' })),
    landed(d, { dw: 2 }),
  ]),
  routed('トランザクションの中と、その直後の読み取りは書き込み用', '読み書きの振り分け', (d) => [
    tx([call('createRoute', { id: 1n, name: 'a' }, wrote(1)), call('routeById', { id: 1n }, one({ id: 1n, name: 'a' }))]), call('routeById', { id: 0n }, one(at('dw'))), landed(d, { dw: 1 }),
  ]),
  routed('トランザクションの外の書き込みは、どこにも残らない', '読み書きの振り分け', (d) => [
    outside('createRoute'), outside('createNamed'), outside('createNamedBack'), outside('handInsertMain'), call('routeById', { id: 0n }, one(at('dr'))), landed(d, {}),
  ], undefined, NO_WRITE_CHECK),
  routed('名前付きの DB の読み取りと書き込み', '名前付きの DB', (d) => [
    call('namedById', { id: 0n }, one(at('mr'))), call('createNamed', { id: 1n, name: 'a' }, wrote(1)), call('createNamedBack', { id: 2n, name: 'b' }, row({ id: 2n, name: 'b' })), landed(d, { mw: 2 }),
  ]),
  routed('名前付きの DB のトランザクションの中の、行を返す書き込み', '名前付きの DB', (d) => [
    tx([
      call('createNamedBack', { id: 1n, name: 'a' }, row({ id: 1n, name: 'a' })), call('renameNamedBack', { id: 0n, name: 'renamed' }, one({ id: 0n, name: 'renamed' })),
      call('namedById', { id: 0n }, one(at('renamed'))), call('createNamedBack', { id: 2n, name: 'b' }, row({ id: 2n, name: 'b' })), call('removeNamedBack', { id: 1n }, one({ id: 1n, name: 'a' })),
    ], 'commit', undefined, 'main'),
    landed(d, { mw: 1 }, { mw: 'renamed' }),
    tx([call('createNamedBack', { id: 3n, name: 'c' }, row({ id: 3n, name: 'c' }))], 'rollback', undefined, 'main'), landed(d, { mw: 1 }, { mw: 'renamed' }),
  ]),
  routed('既定の DB のトランザクションの中で、名前付きの DB の文は断る', '名前付きの DB', (d) => [
    tx([call('createRoute', { id: 1n, name: 'a' }, wrote(1)), call('createNamed', { id: 2n, name: 'b' }, fails({})), call('routeById', { id: 1n }, one({ id: 1n, name: 'a' }))]), landed(d, { dw: 1 }),
  ]),
  routed('手で書いた書き込みは、書き込み用へ行く', '手で書いた入口の行き先', (d) => [
    call('handRead', { id: 0n }, rows(at('dr'))),
    call('handInsert', { id: 1n, name: 'a' }, summary(1)), landed(d, { dw: 1 }), call('handInsertBack', { id: 2n, name: 'b' }, rows({ id: 2n, name: 'b' })), landed(d, { dw: 2 }),
    call('handUpdate', { id: 0n, name: 'u1' }, summary(1)), landed(d, { dw: 2 }, { dw: 'u1' }), call('handUpdateBack', { id: 0n, name: 'u2' }, rows({ id: 0n, name: 'u2' })), landed(d, { dw: 2 }, { dw: 'u2' }),
    call('handDelete', { id: 1n }, summary(1)), landed(d, { dw: 1 }, { dw: 'u2' }), call('handDeleteBack', { id: 2n }, rows({ id: 2n, name: 'b' })), landed(d, {}, { dw: 'u2' }),
  ]),
  routed('手で書いた、WITH で始まる書き込み', '手で書いた入口の行き先', (d) => (d === 'mysql'
    ? [call('handWith', { name: 'with' }, summary(1)), landed(d, {}, { dw: 'with' })]
    : [call('handWith', { id: 5n, name: 'with' }, summary(1)), landed(d, { dw: 1 })]), ['postgres', 'mysql']),
  routed('手で書いた入口の、名前付きの DB', '手で書いた入口の行き先', (d) => [
    call('handReadMain', { id: 0n }, rows(at('mr'))), call('handInsertMain', { id: 1n, name: 'a' }, summary(1)), call('handInsertMainBack', { id: 2n, name: 'b' }, rows({ id: 2n, name: 'b' })), landed(d, { mw: 2 }),
  ]),
  // 書き込みの印が無い文は、読み取りとして扱う。
  routed('書き込みの印を書かない書き込みは、読み取り用へ行く', '手で書いた入口の行き先', (d) => [
    call('handInsertUnmarked', { id: 1n, name: 'a' }, d === 'mysql' ? rows() : rows({ id: 1n, name: 'a' })), landed(d, { dr: 1 }),
  ]),
];

const NEW = { id: 9n, grp: 9n, name: 'nine', qty: 90n };
const ITEM3 = { id: 3n, grp: 2n, name: 'three', qty: 30n };
const watch = (steps: readonly Step[], sees: readonly string[], refuse?: string): Step => ({ do: 'watch', steps, sees, ...(refuse === undefined ? {} : { refuse }) });
const MIDDLEWARE: readonly Case[] = [
  { id: 'middleware に、全部の文が順に見える', item: 6, detail: 'middleware', steps: () => [
    watch([call('itemsByGrp', { grp: 2n }, rows(ITEM3)), call('createItem', NEW, wrote(1))], ['SELECT', 'BEGIN', 'INSERT', 'COMMIT']),
    watch([tx([call('setQty', { id: 9n, qty: 1n }, wrote(1)), call('itemById', { id: 9n }, one({ ...NEW, qty: 1n }))])], ['BEGIN', 'UPDATE', 'SELECT', 'COMMIT']),
    call('itemsByGrp', { grp: 2n }, rows(ITEM3)),
  ] },
  { id: 'middleware が断った文は、DB に届かない', item: 6, detail: 'middleware', steps: () => [
    watch([call('removeItem', { id: 3n }, fails({ message: 'refused' }))], ['BEGIN', 'DELETE', 'ROLLBACK'], 'DELETE'), call('itemsByGrp', { grp: 2n }, rows(ITEM3)),
  ] },
];

/** 利用者が、driver の普通の作り方で開いた接続を渡す。型の変換の設定は、していない。 */
const NO_PLAIN: Except = {
  rust: 'driver は、runtime が開いた接続だけを使う', 'py/postgres': '利用者が開いた接続を渡す、公開の口が無い', 'py/mysql': '利用者が開いた接続を渡す、公開の口が無い',
};
const plain = (id: string, steps: (d: Dialect) => readonly Step[], except: Except = {}, on?: readonly Dialect[]): Case =>
  ({ id, item: 5, detail: '普通の接続', plain: true, except: { ...NO_PLAIN, ...except }, ...(on === undefined ? {} : { on }), steps });
/** MySQL の RETURNING の代わりの処理は、runtime が開いた接続が持つ。 */
const refused: Step = { do: 'tx', steps: [call('createItem', { ...NEW, id: 10n, name: 'ten' }, wrote(1))], end: 'commit', refused: true, expect: fails({}) };
const NO_RETURNING = '行を返す書き込みは、runtime が開いた接続で使う';
const PLAIN: readonly Case[] = [
  plain('普通の接続で、読む・作る・更新する・消す', (d) => [
    call('itemById', { id: 1n }, one({ id: 1n, grp: 1n, name: 'one', qty: 10n })), call('itemsIn', { ids: [3n] }, rows(ITEM3)), call('itemMaybeId', { id: 3n }, rows(ITEM3)),
    call('createItem', { ...NEW, name: "日本語 ' \\ ?" }, wrote(1)), call('createItem', { ...NEW, id: 10n, name: null }, wrote(1)), call('setQty', { id: 9n, qty: 91n }, wrote(1)),
    query(`SELECT CAST(qty AS ${d === 'mysql' ? 'CHAR' : 'TEXT'}) AS q, name FROM confm_items WHERE id = 9`, [{ q: '91', name: "日本語 ' \\ ?" }]), call('itemById', { id: 10n }, one({ ...NEW, id: 10n, name: null })), call('removeItem', { id: 9n }, wrote(1)),
  ]),
  plain('普通の接続で、行を返す書き込み', () => [
    call('createItemBack', NEW, row({ id: 9n, name: 'nine' })), call('setQtyBack', { id: 9n, qty: 91n }, one({ id: 9n, qty: 91n })), call('removeItemBack', { id: 9n }, one({ id: 9n, name: 'nine' })),
  ], { 'go/mysql': NO_RETURNING, 'php/mysql': NO_RETURNING }),
  plain('普通の接続では、行を返す書き込みは失敗し、何も書かない', () => [
    call('createItemBack', NEW, fails({})), call('itemById', { id: 9n }, NONE), call('setQtyBack', { id: 1n, qty: 11n }, fails({})), call('itemById', { id: 1n }, one({ id: 1n, grp: 1n, name: 'one', qty: 10n })),
  ], { ts: '普通の pool でも、行を返す書き込みが使える' }, ['mysql']),
  plain('普通の接続で、親子とトランザクション', () => [
    call('itemsWithParts', {}, rows(
      { id: 1n, name: 'one', parts: [{ id: 11n, item_id: 1n, label: 'p11', tags: [{ id: 111n, part_id: 11n, word: 't111' }] }, { id: 12n, item_id: 1n, label: 'p12', tags: [] }] },
      { id: 2n, name: 'two', parts: [{ id: 21n, item_id: 2n, label: 'p21', tags: [{ id: 211n, part_id: 21n, word: 't211' }] }] }, { id: 3n, name: 'three', parts: [] },
    )),
    tx([call('createItem', NEW, wrote(1))]), tx([call('createItem', { ...NEW, id: 10n, name: 'ten' }, wrote(1))], 'rollback'), call('itemById', { id: 9n }, one(NEW)), call('itemById', { id: 10n }, NONE),
    call('createItem', { ...NEW, id: 11n }, fails({})), call('itemsByGrp', { grp: 2n }, rows(ITEM3)),
  ]),
];

const numbered = (): readonly Step[] => [
  call('handNumbered', { id: 3n, grp: 2n }, rows({ id: 3n, name: 'three' })), call('handNumberedSet', { id: 1n, grp: 7n }, summary(1)),
  call('itemById', { id: 1n }, one({ id: 1n, grp: 7n, name: 'one', qty: 10n })), call('itemById', { id: 3n }, one(ITEM3)),
];
const NUMBERED: readonly Case[] = [
  { id: '番号が順でない引数', item: 1, detail: '番号の引数', on: ['postgres'], steps: numbered }, plain('普通の接続で、番号が順でない引数', numbered, {}, ['postgres']),
];

/** 利用者が、渡した接続で自分で始めたトランザクション。終わらせるのは利用者だけ。 */
const owned = (id: string, steps: (d: Dialect) => readonly Step[], except: Except = {}): Case =>
  ({ id, item: 5, detail: '利用者のトランザクション', plain: true, except: { ...NO_PLAIN, 'ts/postgres': '渡すのは pool で、始めた接続を渡す口が無い', 'ts/mysql': '渡すのは pool で、始めた接続を渡す口が無い', ...except }, steps });
const OWNED: readonly Case[] = [
  owned('利用者のトランザクションの中の書き込みは、利用者が確定し、取り消す', (d) => [
    ownTx([call('createItem', NEW, wrote(1)), ...(d === 'mysql' ? [] : [call('setQtyBack', { id: 1n, qty: 11n }, one({ id: 1n, qty: 11n }))]), call('itemById', { id: 9n }, one(NEW))], 'rollback'),
    call('itemById', { id: 9n }, NONE), call('itemById', { id: 1n }, one({ id: 1n, grp: 1n, name: 'one', qty: 10n })),
    ownTx([call('createItem', NEW, wrote(1)), call('setQty', { id: 9n, qty: 91n }, wrote(1))], 'commit'), call('itemById', { id: 9n }, one({ ...NEW, qty: 91n })),
  ]),
  owned('利用者のトランザクションの中の transaction() は断り、利用者のトランザクションは続く', () => [
    ownTx([call('createItem', NEW, wrote(1)), refused, call('itemById', { id: 9n }, one(NEW))], 'rollback'), call('itemById', { id: 9n }, NONE), call('itemById', { id: 10n }, NONE),
    ownTx([call('createItem', NEW, wrote(1)), refused, call('setQty', { id: 9n, qty: 91n }, wrote(1))], 'commit'), call('itemById', { id: 9n }, one({ ...NEW, qty: 91n })), call('itemById', { id: 10n }, NONE),
  ], { 'ts/sqlite': '同期の入口に、ライブラリのトランザクションの口が無い' }),
];

export const CONNECTIONS: readonly Case[] = [...ROUTES, ...MIDDLEWARE, ...PLAIN, ...NUMBERED, ...OWNED];
