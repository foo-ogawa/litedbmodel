/** Methods that open a transaction, or read on the writer, themselves. */

import { behavior, type Int } from 'behavior-contracts';
import { belongsTo, column, DBModel, hasMany, model, sql, type ColumnsOf } from '../../../src/index';

@model('sc_users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id!: bigint;
  @column.text() email!: string;
  @column.text() name?: string | null;
  @hasMany(() => [User.id, Account.user_id], { order: () => Account.id.asc() })
  declare accounts: Promise<AccountModel[]>;
}
export const User = UserModel as typeof UserModel & ColumnsOf<UserModel>;

@model('sc_accounts')
class AccountModel extends DBModel {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.bigint() user_id!: bigint;
  @column.bigint() balance!: bigint;
  @belongsTo(() => [Account.user_id, User.id])
  declare user: Promise<UserModel | null>;
}
export const Account = AccountModel as typeof AccountModel & ColumnsOf<AccountModel>;

export class ScopesRepo {
  @behavior static async rename(email: string, name: string) {
    return await DBModel.transaction(async () => {
      await User.update([[User.email, email]], [[User.name, name]]);
      return await User.findOne([[User.email, email]]);
    }, { retryOnError: true, retryLimit: 3 });
  }

  /** Nothing is given back, and the row that is read is taken to be there. */
  @behavior static async fill(id: bigint, balance: bigint) {
    await DBModel.transaction(async () => {
      const user = await User.findOne([[User.id, id]]);
      await Account.update([[Account.user_id, user!.id]], [[Account.balance, balance]]);
    });
  }

  @behavior static async add(email: string) {
    return await DBModel.transaction(async () => await User.create([[User.email, email]], { returning: true }));
  }

  @behavior static async addAndRead(email: string) {
    const created = await DBModel.transaction(async () => {
      return await User.create([[User.email, email]], { returning: true });
    });
    return await User.findById(created!);
  }

  @behavior static async preview(id: bigint, name: string) {
    return await DBModel.transaction(async () => {
      await User.update([[User.id, id]], [[User.name, name]]);
      return await User.find([[User.id, id]]);
    }, { rollbackOnly: true });
  }

  /** The options are the caller's; what is around the transaction runs outside it. */
  @behavior static async move(from: bigint, to: bigint, amount: bigint, tries: Int, dry: boolean) {
    const before = await Account.count([]);
    const moved = await Account.transaction(async () => {
      const source = await Account.findOne([[Account.id, from]], { forUpdate: false });
      if (!source) return null;
      await Account.updateMany([
        [[Account.id, from], [Account.balance, source.balance - amount]],
        [[Account.id, to], [Account.balance, amount]],
      ], { keyColumns: Account.id });
      return await Account.findOne([[Account.id, from]]);
    }, { retryLimit: tries, retryDuration: 1, rollbackOnly: dry });
    if (!moved) return null;
    const after = await Account.findOne([[Account.id, to]]);
    return { before, left: moved.balance, there: after?.balance ?? null };
  }

  /** One in another joins it. */
  @behavior static async nested(id: bigint) {
    return await DBModel.transaction(async () => {
      await User.transaction(async () => {
        await Account.delete([[Account.user_id, id]]);
      });
      return await Account.count([]);
    });
  }

  @behavior static async fresh(id: bigint) {
    const user = await DBModel.withWriter(async () => {
      return await User.findOne([[User.id, id]]);
    });
    return user?.name ?? 'nobody';
  }

  @behavior static async withAccounts(min: bigint) {
    return await DBModel.withWriter(async () => {
      const users = await User.find([[sql`${User.id} >= ?`, min]], { order: User.id.asc() });
      for (const user of users) await user.accounts;
      return users;
    });
  }

  /** What is read between two writes is as it is between them. */
  @behavior static async between(id: bigint) {
    return await DBModel.transaction(async () => {
      await Account.delete([[Account.id, 1n]]);
      const user = await User.findOne([[User.id, id]]);
      if (!user) return null;
      const accounts = await user.accounts;
      await Account.delete([[Account.user_id, user.id]]);
      const left = await Account.count([]);
      return { email: user.email, had: accounts.map((a) => a.id), left };
    });
  }

  /** A batch of nothing is a write too: outside a transaction it fails as one. */
  @behavior static async addAll(emails: { email: string }[]) {
    await User.createMany(emails.map((e) => [[User.email, e.email]]));
  }
  @behavior static async renameAll(rows: { id: bigint; name: string }[]) {
    await User.updateMany(rows.map((r) => [[User.id, r.id], [User.name, r.name]]), { keyColumns: User.id });
  }
  @behavior static async writeInWriter(email: string) {
    await DBModel.withWriter(async () => {
      await User.create([[User.email, email]]);
    });
  }

  @behavior static async failing(id: bigint) {
    await DBModel.transaction(async () => {
      await User.update([[User.id, id]], [[User.name, 'lost']]);
      await Account.create([[Account.id, 1n], [Account.user_id, id], [Account.balance, 0n]]);
    });
  }
}

/** Each base has transactions of its own. */
export const LogDB = DBModel.createDBBase({ driver: 'sqlite', database: ':memory:' });

@model('sc_logs')
class LogModel extends LogDB {
  @column.bigint({ primaryKey: true }) id!: bigint;
  @column.text() text!: string;
}
export const Log = LogModel as typeof LogModel & ColumnsOf<LogModel>;

export class LogsRepo {
  @behavior static async log(id: bigint, text: string) {
    await LogDB.transaction(async () => {
      await Log.create([[Log.id, id], [Log.text, text]]);
    });
    return await LogDB.withWriter(async () => await Log.count([]));
  }
}
