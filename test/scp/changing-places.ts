/** Every place a value that may change can come from into a statement, and the constants next to each ({@link ./changing-places.test.ts}). */
import 'reflect-metadata';
import { behavior } from 'behavior-contracts';
import { column, dbNotNull, dbNull, DBModel, model, SKIP, sql, type Column, type ColumnsOf, type Conds, type OrderSpec } from '../../src';

export const now = { group: 7n, column: 'group_id' };
export const settings: Record<string, bigint> = { acme: 7n };
export const TENANT = 'acme';
const hidden = [7n, 8n];
export const addHidden = (g: bigint): void => void hidden.push(g);
const over: { group?: bigint } = now;

@model('places')
class PlaceModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() group_id?: bigint;
  @column.text() status?: string;
}
export const Place = PlaceModel as typeof PlaceModel & ColumnsOf<PlaceModel>;

export const held: { sort: Column; order: OrderSpec; token: unknown } = { sort: Place.group_id as Column, order: Place.id.asc(), token: dbNull() };
export let either = Place.or([[Place.group_id, 1n]]);
export const setEither = (g: bigint): void => void (either = Place.or([[Place.group_id, g]]));

// ── what may change ──

@model('places', { filter: () => ({ [now.column]: 1n }) }) class KeyOfFilterModel extends PlaceModel {}
export const KeyOfFilter = KeyOfFilterModel;
@model('places', { filter: () => ({ [`group_id = ${now.group}`]: true }) }) class TextOfFilterModel extends PlaceModel {}
export const TextOfFilter = TextOfFilterModel;
@model('places', { filter: () => ({ group_id: settings[TENANT] }) }) class ByKeyModel extends PlaceModel {}
export const ByKey = ByKeyModel;
@model('places', { filter: () => [[Place.group_id, hidden]] }) class ListModel extends PlaceModel {}
export const List = ListModel;
@model('places', { order: () => held.sort.desc() }) class SortModel extends PlaceModel {}
export const Sort = SortModel;
@model('places', { order: () => held.order }) class OrderModel extends PlaceModel {}
export const Order = OrderModel;
@model('places', { filter: () => [[Place.status, held.token]] }) class TokenModel extends PlaceModel {}
export const Token = TokenModel;

class MethodBase extends PlaceModel {
  static tenant(): bigint { return 1n; }
  static get FIND_FILTER(): Conds { return [[Place.group_id, this.tenant()]]; }
}
@model('places') class MethodModel extends MethodBase { static tenant(): bigint { return now.group; } }
export const Method = MethodModel;
class StaticBase extends PlaceModel {
  static readonly GROUP: bigint = 1n;
  static get FIND_FILTER(): Conds { return [[Place.group_id, this.GROUP]]; }
}
@model('places') class StaticModel extends StaticBase { static GROUP = now.group; }
export const Static = StaticModel;

@model('places', { filter: () => [[Place.status, 'live']] }) class LiveModel extends PlaceModel {}
export const Live = LiveModel;
export const OPTIONS = { filter: (): Conds => [[Place.group_id, now.group]] };
@model('places', OPTIONS) class OptionsModel extends LiveModel {}
export const Options = OptionsModel;
const more: { filter?: () => Conds } = OPTIONS;
@model('places', { filter: () => [[Place.status, 'live']], ...more }) class SpreadModel extends PlaceModel {}
export const Spread = SpreadModel;
@model('places') class NullNowModel extends PlaceModel { static FIND_FILTER: Conds | null = now.group > 9n ? [[Place.group_id, now.group]] : null; }
export const NullNow = NullNowModel;

@model('place_ids') class IdsModel extends DBModel { @column.bigint() id?: bigint; }
const queried = IdsModel.withQuery(sql`SELECT id FROM places WHERE group_id = ${now.group}`);
export const Queried = queried as typeof IdsModel & ColumnsOf<IdsModel>;

export const FROZEN = Object.freeze({ in: { group: 1n } as { group: bigint } });
export const ASSERTED = { in: { group: 1n } as { group: bigint } } as const;
export const OVER = { group: 1n, ...over } as const;
const { list } = { list: [7n] };
export const addTaken = (g: bigint): void => void list.push(g);
class Tenant {
  readonly id: bigint = 0n;
  constructor(id: bigint) { this.id = id; }
}
export const tenant = new Tenant(7n);

/** Nothing now: the condition it is in is not in the statement. */
export const unset: { status?: string; limit?: number; order?: OrderSpec } = {};
@model('places', { filter: () => [[Place.status, unset.status ?? SKIP]] }) class UnsetModel extends PlaceModel {}
export const Unset = UnsetModel;
/** Overridden in a class without `@model`. */
class BetweenModel extends StaticBase { static readonly GROUP: bigint = now.group; }
@model('places') class BelowModel extends BetweenModel {}
export const Below = BelowModel;
const chosen = { model: PlaceModel };
const choose = (): typeof PlaceModel => chosen.model;
export const Chosen = choose();
export const TYPED: { group: bigint } = { group: 1n } as const;

export class Changing {
  @behavior static async keyOfFilter() { return await KeyOfFilter.find([]); }
  @behavior static async textOfFilter() { return await TextOfFilter.find([]); }
  @behavior static async byKey() { return await ByKey.find([]); }
  @behavior static async inList() { return await List.find([]); }
  @behavior static async inListHere() { return await Place.find([[Place.group_id, hidden]]); }
  @behavior static async taken() { return await Place.find([[Place.group_id, list]]); }
  @behavior static async sorted() { return await Sort.find([]); }
  @behavior static async sortedHere() { return await Place.find([], { order: held.sort.desc() }); }
  @behavior static async columnHere() { return await Place.find([[held.sort, 1n]] as unknown as Conds); }
  @behavior static async ordered() { return await Order.find([]); }
  @behavior static async token() { return await Token.find([]); }
  @behavior static async either() { return await Place.find([either]); }
  @behavior static async method() { return await Method.find([]); }
  @behavior static async ofStatic() { return await Static.find([]); }
  @behavior static async options() { return await Options.find([]); }
  @behavior static async spread() { return await Spread.find([]); }
  @behavior static async nullNow() { return await NullNow.find([]); }
  @behavior static async queried() { return await Queried.find([]); }
  @behavior static async frozen() { return await Place.find([[Place.group_id, FROZEN.in.group]]); }
  @behavior static async asserted() { return await Place.find([[Place.group_id, ASSERTED.in.group]]); }
  @behavior static async over() { return await Place.find([[Place.group_id, OVER.group]]); }
  @behavior static async ofInstance() { return await Place.find([[Place.group_id, tenant.id]]); }
  @behavior static async unset() { return await Unset.find([]); }
  @behavior static async unsetHere() { return await Place.find([[Place.status, unset.status ?? SKIP]]); }
  @behavior static async unsetLimit() { return await Place.find([], { limit: unset.limit }); }
  @behavior static async unsetOrder() { return await Place.find([], { order: unset.order }); }
  @behavior static async below() { return await Below.find([]); }
  @behavior static async chosen() { return await Chosen.find([]); }
  @behavior static async columnName() { return await Place.find([sql`${sql.raw(held.sort.columnName)} > ${1}`]); }
  @behavior static async typed() { return await Place.find([[Place.group_id, TYPED.group]]); }
}

// ── what cannot ──

const STATUS = { live: 'live', kinds: ['a', 'b'] } as const;
export const NESTED = Object.freeze({ in: { live: 'live' } } as const);
const KEY = 'live';
const COLUMN = Place.status;
const NEWEST = Place.id.desc();
const EITHER = Place.or([[Place.status, 'a']], [[Place.status, 'b']]);

@model('places', { filter: () => [[COLUMN, STATUS[KEY]], [Place.group_id, BigInt(5)]], order: () => NEWEST }) class NamedModel extends PlaceModel {}
export const Named = NamedModel;
@model('places', { filter: () => ({ [`${Place.group_id} > ?`]: 1n, status: NESTED.in.live }) }) class ObjectModel extends PlaceModel {}
export const Objects = ObjectModel;
@model('places', { filter: () => [EITHER, [Place.group_id, dbNotNull()], [Place.status, STATUS.kinds]] }) class PiecesModel extends PlaceModel {}
export const Pieces = PiecesModel;
@model('places') class OwnStaticModel extends StaticBase { static readonly GROUP: bigint = 3n; }
export const OwnStatic = OwnStaticModel;
@model('places') class NoFilterModel extends LiveModel { static FIND_FILTER: Conds | null = null; }
export const NoFilter = NoFilterModel;

const HOURS = 60;
const MIXED = { live: 'live', at: new Date('2020-01-01') } as const;
@model('places', { filter: () => [[Place.group_id, HOURS * 24 - 1], [Place.status, `${'li'}ve`], [Place.status, MIXED.live]] }) class ComputedModel extends PlaceModel {}
export const Computed = ComputedModel;
/** The method is one of a class without `@model`. */
class SharedModel extends PlaceModel {
  static tenant(): bigint { return 1n; }
  static get FIND_FILTER(): Conds { return [[Place.group_id, this.tenant()]]; }
}
@model('places') class SharingModel extends SharedModel {}
export const Sharing = SharingModel;
export const OtherDB = DBModel.createDBBase({ driver: 'sqlite', database: ':memory:' });
@model('others') class OtherModel extends OtherDB { @column.bigint({ primaryKey: true }) id?: bigint; }
export const Other = OtherModel.asModel();

export class Staying {
  @behavior static async named() { return await Named.find([]); }
  @behavior static async objects() { return await Objects.find([]); }
  @behavior static async pieces() { return await Pieces.find([]); }
  @behavior static async ownStatic() { return await OwnStatic.find([]); }
  @behavior static async noFilter() { return await NoFilter.find([]); }
  @behavior static async computed() { return await Computed.find([]); }
  @behavior static async sharing() { return await Sharing.find([]); }
  @behavior static async otherTransaction(id: bigint) { await OtherDB.transaction(async () => { await Other.delete([[Other.id, id]]); }); }
  @behavior static async here(status: string) { return await Place.find([[COLUMN, status], EITHER], { order: NEWEST }); }
}
