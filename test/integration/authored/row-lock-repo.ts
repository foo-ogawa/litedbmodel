/** Reads that ask for a lock, in methods that are generated. */

import { behavior, type Int } from 'behavior-contracts';
import { column, DBModel, model, SKIP, type ColumnsOf } from '../../../src/index';

@model('rl_owners')
class RowModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  /** It has an index. */
  @column.bigint() team?: bigint;
  @column.text() name?: string | null;
}
export const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;

@model('rl_items')
class PairModel extends DBModel {
  @column.bigint({ primaryKey: true }) owner?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
}
export const Pair = PairModel as typeof PairModel & ColumnsOf<PairModel>;

/** No table has this name. */
@model('rl_named')
class NamedModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
  static QUERY = 'SELECT id, name FROM rl_owners';
}
export const Named = NamedModel as typeof NamedModel & ColumnsOf<NamedModel>;

/** The lock is in the QUERY. */
@model('rl_locking')
class LockingModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string | null;
  static QUERY = 'SELECT id, name FROM rl_owners WHERE id = 1 FOR UPDATE';
}
export const Locking = LockingModel as typeof LockingModel & ColumnsOf<LockingModel>;

export class RowLockRepo {
  @behavior static async byId(ids: bigint[]) {
    return await Row.findById({ values: ids.map((id) => [id]) }, { forUpdate: true });
  }
  @behavior static async byIdShared(ids: bigint[]) {
    return await Row.findById({ values: ids.map((id) => [id]) }, { forShare: true });
  }
  @behavior static async byList(ids: bigint[]) {
    return await Row.find([[Row.id, ids]], { order: Row.id.asc(), forUpdate: true });
  }
  @behavior static async byAlias(ids: bigint[]) {
    return await Row.find([['o.id', ids]], { tableName: 'rl_owners AS o', order: 'o.id', forUpdate: true });
  }
  @behavior static async byTeam(teams: bigint[]) {
    return await Row.find([[Row.team, teams]], { forUpdate: true });
  }
  @behavior static async byListIfGiven(id: bigint, ids?: bigint[]) {
    return await Row.find([[`${Row.id} >= ?`, id], [Row.id, ids ?? SKIP]], { forUpdate: true });
  }
  /** The next of a queue: one row at most is locked, so that others can take the ones after it. */
  @behavior static async next(teams: bigint[], limit: Int) {
    return await Row.find([[Row.team, teams]], { order: Row.id.asc(), limit, forUpdate: true });
  }
  @behavior static async byPair(owner: bigint, id: bigint) {
    return await Pair.findById({ values: [[owner, id]] }, { forUpdate: true });
  }
}

/** The database would lock no row for these: each fails, and none is generated. */
export class QueryLockRepo {
  @behavior static async found(id: bigint) {
    return await Named.find([[Named.id, id]], { forUpdate: true });
  }
}
export class QueryByIdLockRepo {
  @behavior static async found(id: bigint) {
    return await Named.findById({ values: [[id]] }, { forShare: true });
  }
}
export class CteLockRepo {
  @behavior static async found(id: bigint) {
    return await Row.findOne([[Row.id, id]], { cte: { name: 'recent', sql: 'SELECT id, team, name FROM rl_owners', params: [] }, tableName: 'recent', forUpdate: true });
  }
}
