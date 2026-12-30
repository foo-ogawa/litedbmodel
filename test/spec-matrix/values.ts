/**
 * Where a value may be given to the library, and the kinds of values: what each does in each place.
 *
 * Does: lists the places and the kinds, and says of each pair what is right: taken with this outcome, or left out. A pair
 * that is not written is refused before anything is sent.
 * Does not: values one by one, combinations of places (`declarations.ts`), whether the database is right.
 * Takes as given: the types of the library say which kinds a place takes (`legal.ts` asks the compiler).
 * Says for sure: every pair is run; a place of `SelectOptions` and of the methods of a column cannot be missing here.
 */
import { column, DBModel, dbDynamic, dbRaw, hasMany, model, parentRef, SKIP, sql, type ColumnsOf, type SelectOptions } from '../../src';

/** The published version, over which the same places are run, has `number()` for `float()`. */
const real = (): PropertyDecorator => ('float' in column ? column.float() : (column as { number(): PropertyDecorator }).number());

@model('sm_posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.bigint() user_id?: bigint;
  @column.text() title?: string | null;
}
export const Post = PostModel as typeof PostModel & ColumnsOf<PostModel>;

@model('sm_users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() name?: string | null;
  @column.text() status?: string | null;
  @column.bigint() n?: bigint | null;
  @real() f?: number | null;
  @column.datetime() at?: string | null;
  /** A column whose type the model does not say, of bytes. */
  @column.passthrough() raw?: unknown;
  @column.json<unknown>() doc?: unknown;
}
export const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

/** A filter whose value a call gives. */
export const given: { value: unknown } = { value: undefined };
@model('sm_users', { filter: () => [[Filtered.status, given.value as string]] })
class FilteredModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() status?: string | null;
}
export const Filtered = FilteredModel as typeof FilteredModel & ColumnsOf<FilteredModel>;
@model('sm_users')
class OwnerModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  // The condition of a relation is asked for at each read, as the filter is.
  @hasMany(() => [Owner.id, Post.user_id], { order: () => Post.id.asc(), where: () => [[Post.title, given.value as string]] })
  declare posts: Promise<PostModel[]>;
}
export const Owner = OwnerModel as typeof OwnerModel & ColumnsOf<OwnerModel>;

/** The rows of a query. */
@model('sm_asked')
class AskedModel extends DBModel {
  @column.bigint() id?: bigint;
  static of(v: string | null) { return this.withQuery(sql`SELECT * FROM sm_users WHERE status = ${v}`); }
}
export const Asked = AskedModel as typeof AskedModel & ColumnsOf<AskedModel>;

/** The rows: `id` 1 is of status `a`, 2 of `b`, 3 of none, 4 of `1`; posts of 1 and 2. `name` is `dflt` where nothing is written. */
export const USERS = [
  { id: 1, name: 'Ada', status: 'a', n: 1, f: 1.5, at: '2026-01-02 03:04:05' }, { id: 2, name: 'Bob', status: 'b', n: 2, f: null, at: null },
  { id: 3, name: 'Cy', status: null, n: null, f: null, at: null }, { id: 4, name: 'Dee', status: '1', n: 4, f: null, at: null },
];

// ── the kinds ───────────────────────────────────────────────────────────────
const at = new Date('2026-01-02T03:04:05.000Z');
export const KINDS = {
  text: 'a', emptyText: '', integer: 1n, number: 1, fraction: 1.5, nan: NaN, infinity: Infinity, over64: 2n ** 64n, boolean: true, null: null, undefined, skip: SKIP,
  date: at, invalidDate: new Date(NaN), emptyList: [] as never[], list: ['a', 'b'], integers: [1n, 2n], listOfNull: ['a', null], listOfUndefined: ['a', undefined], listOfSkip: ['a', SKIP],
  object: { a: 1 }, objects: [{ a: 1 }, { a: 2 }], bytes: new Uint8Array([1, 2]), sql: dbRaw("'a'"), function: () => 'a', symbol: Symbol('x'),
} as const;
export type Kind = keyof typeof KINDS;

// ── the places ──────────────────────────────────────────────────────────────
/** What a call sees of its value: the ids it found, or the value it stored in the row `id`. */
export type Shape = 'ids' | 'name' | 'n' | 'f' | 'at' | 'raw' | 'doc';
export interface Place { readonly sees: Shape; readonly call: (v: never) => Promise<unknown>; /** What is seen when nothing is written in the place. */ readonly without: unknown; readonly id: bigint }
const ids = (call: Place['call'], without: unknown = [1, 2, 3, 4]): Place => ({ sees: 'ids', call, without, id: 1n });
/** A row that is made: without a value it has the default of the column. */
const makes = (sees: Shape, call: Place['call']): Place => ({ sees, call, without: sees === 'name' ? 'dflt' : null, id: 9n });
/** A row that is there: without a value it keeps its own. */
const keeps = (sees: Shape, call: Place['call']): Place => ({ sees, call, without: USERS[0][sees as 'name'] ?? null, id: 1n });

/** The value of the row beside in a batch: a list when the one looked at is, as lists of one length can be read as more rows. */
export const beside = <T>(v: unknown, one: T, list: readonly T[]): T => (Array.isArray(v) ? (list as never) : one);

export const PLACES = {
  'cond text': ids((v) => User.find([[User.status, v]])),
  'cond integer': ids((v) => User.find([[User.n, v]])),
  'cond float': ids((v) => User.find([[User.f, v]])),
  'cond datetime': ids((v) => User.find([[User.at, v]])),
  'cond list item': ids((v) => User.find([[User.status, ['b', v]]])),
  'cond tuple item': ids((v) => User.find([[[User.n, User.status], [[1n, v]]]])),
  'cond eq': ids((v) => User.find({ ...User.status.eq(v) })),
  'cond in': ids((v) => User.find({ ...User.status.in(['b', v]) })),
  'cond sql tuple': ids((v) => User.find([[sql`${User.status} = ?`, v]])),
  'cond sql hole': ids((v) => User.find([sql`${User.status} = ${v}`])),
  'cond or': ids((v) => User.find([User.or([[User.name, 'Bob']], [[User.status, v]])]), [2]),
  'cond subquery': ids((v) => User.find([User.exists([[Post.user_id, parentRef(User.id)], [Post.title, v]])]), [1, 2]),
  'cond update': ids(async (v) => { await User.update([[User.status, v]], [[User.name, 'x']]); return User.find([[User.name, 'x']]); }),
  'cond delete': ids(async (v) => { await User.delete([[User.status, v]]); return User.find([]); }),
  'filter of a model': ids((v) => { given.value = v; return Filtered.find([]); }),
  'where of a relation': ids(async (v) => { given.value = v; const [first] = await Owner.find([[Owner.id, 1n]]); return first.posts; }, [1, 2]),
  'hole of a query': ids((v) => Asked.of(v).find([])),
  'param of a query': ids((v) => User.query('SELECT * FROM sm_users WHERE status = ?', [v])),
  'param of a join': ids((v) => User.find([], { join: 'JOIN sm_posts p ON p.user_id = sm_users.id AND p.title = ?', joinParams: [v], select: 'sm_users.id' }), [1, 2]),
  'param of dbDynamic': keeps('name', (v) => User.update([[User.id, 1n]], [[User.name, dbDynamic('COALESCE(?, name)', [v])]])),
  limit: ids((v) => User.find([], { order: User.id.asc(), limit: v })),
  offset: ids((v) => User.find([], { order: User.id.asc(), limit: 2, offset: v }), [1, 2]),
  'key of findById': ids((v) => User.findById({ values: [[v]] })),
  'create text': makes('name', (v) => User.create([[User.id, 9n], [User.name, v]])),
  'create integer': makes('n', (v) => User.create([[User.id, 9n], [User.n, v]])),
  'create float': makes('f', (v) => User.create([[User.id, 9n], [User.f, v]])),
  'create datetime': makes('at', (v) => User.create([[User.id, 9n], [User.at, v]])),
  'createMany text': makes('name', (v) => User.createMany([[[User.id, 9n], [User.name, v]], [[User.id, 8n], [User.name, beside(v, 'x', ['x', 'y'])]]])),
  'createMany integer': makes('n', (v) => User.createMany([[[User.id, 9n], [User.n, v]], [[User.id, 8n], [User.n, beside(v, 7n, [7n, 8n])]]])),
  'createMany float': makes('f', (v) => User.createMany([[[User.id, 9n], [User.f, v]], [[User.id, 8n], [User.f, beside(v, 7, [7, 8])]]])),
  'createMany datetime': makes('at', (v) => User.createMany([[[User.id, 9n], [User.at, v]], [[User.id, 8n], [User.at, beside(v, at, [at, at])]]])),
  'update text': keeps('name', (v) => User.update([[User.id, 1n]], [[User.name, v], [User.n, 1n]])),
  'update float': keeps('f', (v) => User.update([[User.id, 1n]], [[User.f, v], [User.n, 1n]])),
  'update datetime': keeps('at', (v) => User.update([[User.id, 1n]], [[User.at, v], [User.n, 1n]])),
  'updateMany text': keeps('name', (v) => User.updateMany([[[User.id, 1n], [User.name, v]], [[User.id, 2n], [User.name, beside(v, 'x', ['x', 'y'])]]], { keyColumns: User.id })),
  'updateMany float': keeps('f', (v) => User.updateMany([[[User.id, 1n], [User.f, v]], [[User.id, 2n], [User.f, beside(v, 7, [7, 8])]]], { keyColumns: User.id })),
  'updateMany datetime': keeps('at', (v) => User.updateMany([[[User.id, 1n], [User.at, v]], [[User.id, 2n], [User.at, beside(v, at, [at, at])]]], { keyColumns: User.id })),
  'updateMany key': keeps('name', (v) => User.updateMany([[[User.id, v], [User.name, 'x']]], { keyColumns: User.id })),
  'createMany key': keeps('name', async (v) => { await User.delete([[User.id, [1n, 2n]]]); await User.createMany([[[User.id, v], [User.name, 'x']], [[User.id, beside(v, 8n, [8n, 7n])], [User.name, 'y']]]); }),
  'create bytes': makes('raw', (v) => User.create([[User.id, 9n], [User.raw, v]])),
  'createMany bytes': makes('raw', (v) => User.createMany([[[User.id, 9n], [User.raw, v]], [[User.id, 8n], [User.raw, beside(v, 'x', ['x', 'y'])]]])),
  'update bytes': keeps('raw', (v) => User.update([[User.id, 1n]], [[User.raw, v], [User.n, 1n]])),
  'updateMany bytes': keeps('raw', (v) => User.updateMany([[[User.id, 1n], [User.raw, v]], [[User.id, 2n], [User.raw, beside(v, 'x', ['x', 'y'])]]], { keyColumns: User.id })),
  'create json': makes('doc', (v) => User.create([[User.id, 9n], [User.doc, v]])),
  'createMany json': makes('doc', (v) => User.createMany([[[User.id, 9n], [User.doc, v]], [[User.id, 8n], [User.doc, beside<unknown>(v, { x: 7 }, [{ x: 7 }, { x: 8 }])]]])),
  'update json': keeps('doc', (v) => User.update([[User.id, 1n]], [[User.doc, v], [User.n, 1n]])),
  'updateMany json': keeps('doc', (v) => User.updateMany([[[User.id, 1n], [User.doc, v]], [[User.id, 2n], [User.doc, beside<unknown>(v, { x: 7 }, [{ x: 7 }, { x: 8 }])]]], { keyColumns: User.id })),
  'upsert text': keeps('name', (v) => User.create([[User.id, 1n], [User.name, v]], { onConflict: User.id, onConflictUpdate: 'all' })),
} as const satisfies Record<string, Place>;
export type PlaceName = keyof typeof PLACES;

/** Every option of a read that takes a value is a place; the others are text or a choice of the declaration. An option that is new fails here. */
export const OPTIONS: Record<keyof SelectOptions, PlaceName | 'not a value'> = {
  limit: 'limit', offset: 'offset', joinParams: 'param of a join', cte: 'param of a join',
  order: 'not a value', select: 'not a value', group: 'not a value', tableName: 'not a value', append: 'not a value', forUpdate: 'not a value', forShare: 'not a value', join: 'not a value',
};

// ── what is right ───────────────────────────────────────────────────────────
/**
 * `seen`: the value is taken, and this is found or stored. `left out`: as if nothing were written in the place. `refused`: it fails
 * before a statement is sent. `fails`: it fails, here or at the driver, and nothing is found or stored.
 */
export type Expected = { readonly seen: unknown } | 'left out' | 'refused' | 'fails';
const seen = (value: unknown): Expected => ({ seen: value });
type Row = Partial<Record<Kind, Expected>>;

/**
 * The kinds a column takes, by its declaration: the design item COL-4. `null`, an `undefined`, a SKIP and what `sql` makes are no
 * values of a type. What a column of floating-point numbers takes of NaN and of an infinite number is a matter of the database.
 */
const TAKEN = {
  text: ['text', 'emptyText'],
  bigint: ['integer', 'number', 'over64'],
  float: ['number', 'fraction', 'nan', 'infinity'],
  datetime: ['text', 'emptyText', 'date'],
  passthrough: ['text', 'emptyText', 'bytes'],
  json: ['text', 'emptyText', 'number', 'fraction', 'boolean', 'object', 'objects', 'emptyList', 'list', 'integers', 'listOfNull', 'listOfUndefined'],
} as const satisfies Record<string, readonly Kind[]>;
const ONE: readonly Kind[] = ['text', 'emptyText', 'integer', 'number', 'fraction', 'nan', 'infinity', 'over64', 'boolean', 'date', 'invalidDate', 'object', 'bytes', 'function', 'symbol'];
const LISTS: Partial<Record<Kind, Kind>> = { list: 'text', integers: 'integer', listOfNull: 'text', listOfUndefined: 'text', objects: 'object' };
/** Every kind a column does not take is refused; `lists` where a list is compared with it, each item by itself. */
const refusals = (family: keyof typeof TAKEN, lists: 'lists' | 'one value', as: Expected = 'refused'): Row => {
  const taken: readonly Kind[] = TAKEN[family];
  const refused = [
    ...ONE.filter((kind) => !taken.includes(kind)),
    ...(lists === 'one value' && !taken.includes('emptyList') ? ['emptyList' as const] : []),
    ...(Object.entries(LISTS) as [Kind, Kind][]).filter(([list, of]) => (lists === 'lists' ? !taken.includes(of) : !taken.includes(list))).map(([list]) => list),
  ];
  return Object.fromEntries(refused.map((kind) => [kind, as]));
};

/** A condition on a text: the design items COND-1, COND-6 and COL-10. */
const condition = (of: (...ids: number[]) => unknown[]): Row => ({
  ...refusals('text', 'lists'),
  text: seen(of(1)), emptyText: seen(of()), null: seen(of(3)), undefined: seen(of()), skip: 'left out', emptyList: seen(of()), list: seen(of(1, 2)), listOfNull: seen(of(1)),
  sql: seen(of(1)), listOfSkip: 'refused',
});
const only = (...found: number[]): unknown[] => found;
const but = (...found: number[]): unknown[] => [1, 2, 3, 4].filter((id) => !found.includes(id));
/** A value of a write: COND-6, COL-10, WRITE-1. */
const text: Row = { ...refusals('text', 'one value'), text: seen('a'), emptyText: seen(''), null: seen(null), undefined: 'left out', skip: 'left out', sql: seen('a'), listOfSkip: 'refused' };
const float: Row = { ...refusals('float', 'one value'), number: seen(1), fraction: seen(1.5), null: seen(null), undefined: 'left out', skip: 'left out', listOfSkip: 'refused' };
const time: Row = { ...refusals('datetime', 'one value'), null: seen(null), undefined: 'left out', skip: 'left out', listOfSkip: 'refused' };
const integer: Row = { ...refusals('bigint', 'one value'), integer: seen(1), number: seen(1), null: seen(null), undefined: 'left out', skip: 'left out', over64: 'fails', listOfSkip: 'refused' };
/** A column of bytes that is declared `passthrough`: the bytes given, and of a text its own (GEN-19). */
const bytes: Row = { ...refusals('passthrough', 'one value'), bytes: seen('x0102'), text: seen('x61'), null: seen(null), undefined: 'left out', skip: 'left out', listOfSkip: 'refused' };
/** A column of JSON: the document given (COL-3). */
const json: Row = {
  ...refusals('json', 'one value'), null: seen(null), undefined: 'left out', skip: 'left out', listOfSkip: 'refused',
  object: seen({ a: 1 }), objects: seen([{ a: 1 }, { a: 2 }]), list: seen(['a', 'b']), emptyList: seen([]), listOfNull: seen(['a', null]), number: seen(1), fraction: seen(1.5), boolean: seen(true), text: seen('a'), integers: 'fails', emptyText: seen(''), listOfUndefined: seen(['a', null]),
};
/** A count: COND-3. */
const count = (found: unknown[]): Row => ({ number: seen(found), undefined: 'left out', fraction: 'refused', nan: 'refused', infinity: 'refused' });
/** An item that is no condition of its own: a SKIP is no value there (COND-6). */
const item: Row = { skip: 'refused', listOfSkip: 'refused' };
/** A parameter of raw SQL: COND-6. */
const param: Row = { text: seen([1]), skip: 'refused', listOfSkip: 'refused' };

/** A place is written here before it compiles. What a place does with a kind that is not written is what the published version does (`published/`). */
export const EXPECTED: Record<PlaceName, Row> = {
  'cond text': condition(only), 'cond or': condition((...f) => [...new Set([...f, 2])].sort()), 'filter of a model': condition(only),
  'cond update': { ...condition(only), skip: 'refused' }, 'cond delete': { ...condition(but), skip: 'refused' },
  'cond integer': { ...refusals('bigint', 'lists'), integer: seen([1]), number: seen([1]), null: seen([3]), undefined: seen([]), skip: 'left out', emptyList: seen([]), integers: seen([1, 2]), listOfSkip: 'refused' },
  'cond float': { ...refusals('float', 'lists'), fraction: seen([1]), null: seen([2, 3, 4]), undefined: seen([]), skip: 'left out', emptyList: seen([]), listOfSkip: 'refused' },
  'cond datetime': { ...refusals('datetime', 'lists'), null: seen([2, 3, 4]), undefined: seen([]), skip: 'left out', emptyList: seen([]), listOfSkip: 'refused' },
  'cond list item': { ...refusals('text', 'one value'), ...item, text: seen([1, 2]), null: seen([2]), undefined: seen([2]) },
  'cond tuple item': { ...refusals('text', 'one value'), ...item, text: seen([1]), null: seen([]), undefined: seen([]) },
  'cond eq': { ...refusals('text', 'lists'), text: seen([1]), emptyText: seen([]), skip: 'left out' }, 'cond in': { ...refusals('text', 'one value'), text: seen([1, 2]), emptyText: seen([2]), skip: 'refused' },
  'cond sql tuple': { ...refusals('text', 'lists'), text: seen([1]), skip: 'left out', listOfSkip: 'refused' },
  'cond sql hole': { ...refusals('text', 'lists'), ...item, text: seen([1]) },
  'cond subquery': { ...refusals('text', 'lists'), text: seen([1]), null: seen([]), undefined: seen([]), skip: 'left out', emptyList: seen([]), list: seen([1, 2]), listOfSkip: 'refused' },
  'where of a relation': { ...refusals('text', 'lists', 'fails'), text: seen([1]), null: seen([]), undefined: seen([]), skip: 'left out', emptyList: seen([]), list: seen([1, 2]), listOfSkip: 'fails' },
  'hole of a query': { text: seen([1]), skip: 'refused', listOfSkip: 'refused' },
  'param of a query': param, 'param of a join': param,
  'param of dbDynamic': { text: seen('a'), null: seen('Ada'), skip: 'refused', listOfSkip: 'refused' },
  limit: count([1]), offset: count([2, 3]),
  'key of findById': { ...refusals('bigint', 'one value'), integer: seen([1]), number: seen([1]), undefined: seen([]), skip: 'refused', listOfSkip: 'refused' },
  'create text': text, 'createMany text': text, 'update text': text, 'updateMany text': text, 'upsert text': text,
  'create integer': integer, 'createMany integer': integer,
  'create float': float, 'createMany float': float, 'update float': float, 'updateMany float': float,
  'create datetime': time, 'createMany datetime': time, 'update datetime': time, 'updateMany datetime': time,
  'create bytes': bytes, 'createMany bytes': bytes, 'update bytes': bytes, 'updateMany bytes': bytes,
  'create json': json, 'createMany json': json, 'update json': json, 'updateMany json': json,
  'updateMany key': { ...refusals('bigint', 'one value'), integer: seen('x'), number: seen('x'), undefined: 'refused', skip: 'refused', listOfSkip: 'refused' },
  'createMany key': { ...refusals('bigint', 'one value', 'fails'), integer: seen('x'), number: seen('x'), listOfSkip: 'fails' },
};
