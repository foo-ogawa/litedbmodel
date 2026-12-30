// The `#region <symbol>` blocks are shown on the API page of that symbol (`npm run docs:check`).
import { beforeAll, expect, it } from 'vitest';
import {
  DBModel, model, column, parentRef, sql,
  dbNull, dbNotNull, dbTrue, dbFalse, dbIn,
} from 'litedbmodel';

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.text() status?: string;
  @column.boolean() active?: boolean;
  @column.text() deleted_at?: string;
}
const User = UserModel.asModel();

@model('orders')
class OrderModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() user_id?: bigint;
  @column.text() status?: string;
}
const Order = OrderModel.asModel();

@model('active_users')
class ActiveUserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
const ActiveUser = ActiveUserModel.asModel();

DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });

beforeAll(async () => {
  await DBModel.execute('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, status TEXT, active INTEGER, deleted_at TEXT)');
  await DBModel.execute('CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, status TEXT)');
  await DBModel.execute("INSERT INTO users VALUES (1, 'a', 'active', 1, NULL), (2, 'b', 'pending', 0, '2026-01-01')");
  await DBModel.execute("INSERT INTO orders VALUES (1, 1, 'paid')");
});

const names = (users: UserModel[]) => users.map((u) => u.name);

// @verifies COND-8-01
it('values in a condition', async () => {
  // #region dbNull dbNotNull dbTrue dbFalse dbIn
  const alive = await User.find([[User.deleted_at, dbNull()]]);
  const deleted = await User.find([[User.deleted_at, dbNotNull()]]);
  const active = await User.find([[User.active, dbTrue()]]);
  const inactive = await User.find([[User.active, dbFalse()]]);
  const listed = await User.find([[User.status, dbIn(['active', 'pending'])]]);
  // #endregion
  expect([names(alive), names(deleted), names(active), names(inactive), names(listed)])
    .toEqual([['a'], ['b'], ['a'], ['b'], ['a', 'b']]);
});

// @verifies COND-5-01
it('subqueries', async () => {
  // #region DBModel.inSubquery DBModel.notInSubquery
  const buyers = await User.find([
    User.inSubquery([User.id, Order.user_id], [[Order.status, 'paid']]),
  ]);
  const others = await User.find([
    User.notInSubquery([User.id, Order.user_id], [[Order.status, 'paid']]),
  ]);
  // #endregion
  expect([names(buyers), names(others)]).toEqual([['a'], ['b']]);
  // #region DBModel.exists DBModel.notExists parentRef
  const withOrders = await User.find([
    User.exists([[Order.user_id, parentRef(User.id)]]),
  ]);
  const withoutOrders = await User.find([
    User.notExists([[Order.user_id, parentRef(User.id)]]),
  ]);
  // #endregion
  expect([names(withOrders), names(withoutOrders)]).toEqual([['a'], ['b']]);
});

// @verifies RAW-1-01, RAW-2-01, QM-1-01
it('SQL of your own', async () => {
  // #region DBModel.query
  const found = await User.query('SELECT * FROM users WHERE status = ?', ['pending']);
  // #endregion
  expect(names(found)).toEqual(['b']);
  // #region DBModel.execute
  const result = await DBModel.execute(sql`SELECT COUNT(*) AS n FROM ${User}`);
  // #endregion
  expect(result.rows).toEqual([{ n: 2 }]);
  // #region DBModel.withQuery
  // The query becomes the source the model reads from, under the model's table name
  const Active = ActiveUser.withQuery(sql`SELECT ${User.id}, ${User.name} FROM ${User} WHERE ${User.status} = ${'active'}`);
  const active = await Active.find([]);
  // #endregion
  expect(active.map((u) => u.name)).toEqual(['a']);
});

// #region DBModel.find query-model-view-model
// A view holds the query of an aggregate with no argument; the column types are those of the model
@model('user_order_counts')
class UserOrderCountModel extends DBModel {
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.bigint() order_count?: bigint;
}
const UserOrderCount = UserOrderCountModel.asModel();
// #endregion

// #region DBModel.withQuery query-model-argument-model
// A query with an argument is filtered inside the query
@model('status_totals')
class StatusTotalModel extends DBModel {
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.bigint() total?: bigint;
  @column.decimal() average?: string;

  static ofStatus(status: string) {
    return this.withQuery(sql`
      SELECT ${Order.user_id}, SUM(${Order.id}) AS total, AVG(${Order.id}) AS average
      FROM ${Order} WHERE ${Order.status} = ${status}
      GROUP BY ${Order.user_id}`);
  }
}
const StatusTotal = StatusTotalModel.asModel();
// #endregion

// @verifies QM-1-01
it('a model over a view, a query with an argument, and a query for one place', async () => {
  await DBModel.execute('CREATE VIEW user_order_counts AS SELECT user_id, COUNT(*) AS order_count FROM orders GROUP BY user_id');
  // #region DBModel.find query-model-view
  // CREATE VIEW user_order_counts AS SELECT user_id, COUNT(*) AS order_count FROM orders GROUP BY user_id
  const busy = await UserOrderCount.find([[`${UserOrderCount.order_count} >= ?`, 1n]], { order: UserOrderCount.order_count.desc(), limit: 10 });
  // #endregion
  expect(busy.map((r) => [r.user_id, r.order_count])).toEqual([[1n, 1n]]);

  // #region DBModel.withQuery query-model-argument
  const paid = await StatusTotal.ofStatus('paid').find([[`${StatusTotal.total} > ?`, 0n]]);
  // #endregion
  expect(paid.map((r) => [r.user_id, r.total, r.average])).toEqual([[1n, 1n, '1']]);

  // #region DBModel.query query-model-once
  const rows = await User.query('SELECT u.* FROM users u JOIN orders o ON o.user_id = u.id WHERE o.status = ?', ['paid']);
  // #endregion
  expect(names(rows)).toEqual(['a']);
});
