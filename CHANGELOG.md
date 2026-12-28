# Changelog

## 1.2.32

- Fixed: two ways to give a list in place of one value were left after 1.2.31, and could take rows that were not named, without an error, on every database. Upgrade if values from outside of the application are passed to `dbCast()`, `dbUuid()`, `dbIn()` or `dbCastIn()` without a check of their type.
  - A list as the value of `dbCast()` or `dbUuid()`, where one value stands: `find`, `update` and `delete` could take other rows, and a write could store the text of the list.
  - A list inside the list of `dbIn()` or `dbCastIn()` in the conditions of `inSubquery()`, `notInSubquery()`, `exists()` and `notExists()`. Outside of a subquery 1.2.31 refuses it.
  - These now throw a `TypeError` (`a list is no value of a column (in '…')`) before the statement is sent. A list for a `dbCast()` to an array or JSON type is unchanged on PostgreSQL and SQLite; on MySQL, where the driver sends a list as its values, it is refused for every type. The list of values of `dbIn()` and `dbCastIn()` is unchanged.

## 1.2.31

- Fixed: a list given in place of one value could read or write rows that were not named. Upgrade if values from outside of the application are passed as keys or in conditions without a check of their type.
  - As a key or a value of `updateMany` or `createMany` (with `onConflict` too), it wrote other rows on PostgreSQL. As a key of `findById`, it read other rows on PostgreSQL and MySQL.
  - Among the values of a condition (`[[User.id, [v]]]`, where `v` is a list), `find`, `update`, `delete` and the others took the rows of the inner list too on MySQL, and on PostgreSQL with a condition of the `sql` template (``sql`${User.id} IN (${[v]})` ``).
  - These now throw a `TypeError` (`a list is no value of a column (in '…')`) before the statement is sent. A list for a column whose model declares no type in `createMany` or as a value of `updateMany` is still refused by the database or written as text into that one row; no other row changes.
- Fixed: `createMany` on PostgreSQL could insert more rows than it was given when a list of objects was the value of a JSON column whose model declares no type. It now writes the rows as given. If you write such values, check the table for rows you did not write.
- Fixed: a list in the place of one value of a condition (``[sql`${User.age} < ?`, [v]]``, where `v` is a list) was compared as the text of the list on SQLite and PostgreSQL, without an error. With `<>`, `NOT IN`, `<` or `BETWEEN`, `find`, `update` and `delete` could take rows that were not named, up to every row. Upgrade if values from outside of the application are passed in conditions without a check of their type.
  - It now throws a `TypeError` (`a list is no value of a column (in '…')`) before the statement is sent, for a column declared with a type whose values are no lists: `@column.bigint()`, `number()`, `boolean()`, `datetime()`, `date()`, `decimal()`, `uuid()`, and `@column()` on a property of type `string`, `number`, `boolean`, `bigint` or `Date` when TypeScript compiles with `emitDecoratorMetadata`. This holds for the list of `IN`, a condition with one `?` or with more (`BETWEEN`; new on MySQL too) and the values of an `sql` condition.
  - A column of an array type or `@column.json()` is compared with a list, as before. A condition whose types are not known is unchanged: another `@column()`, `@column.custom()`, a condition that names something else than columns of the model and its table, and the SQL of `execute()` and `query()`. Check the type of values from outside before you pass them.
- Fixed: an SQL value (`dbRaw()`, `dbNow()`, `dbNull()`, `dbDynamic()`, `dbCast()`) in the list of a condition, or in an `sql` condition with two or more values, was compared as a text and was not run as SQL. The condition took other rows without an error, on every database: `IN` left out the rows the SQL value names, and `NOT IN` found, updated and deleted rows it was to leave out. An `sql` condition with two or more values (``sql`${User.age} > ${15} AND ${User.id} <> ${dbRaw('2')}` ``, ``sql`${User.age} > ${15} AND ${User.created_at} < ${dbNow()}` ``) could find, update and delete rows it was to leave out, on every database. On PostgreSQL and MySQL the database often refused it for a column of numbers or times. The ends of `BETWEEN` could take rows of another range on every database. `IN` for a composite key and the lists in a subquery had the same fault, and so had an SQL value given to `dbCast()`. The SQL value is now run as SQL there too. A list or a condition in the place of one value (`dbIn()`, `dbTupleIn()`, a subquery) throws a `TypeError` (`a list is no value of a column (in 'dbIn()')`) before the statement is sent. If you update or delete with such a condition, check the rows it changed. One SQL value that is not in a list (`[[User.name, dbRaw('…')]]`) is unchanged.
- Fixed: an SQL value such as `dbRaw()` was used as a text, without an error, in these places. The call now throws a `TypeError` (`an SQL value such as dbRaw() is not taken here (in '…')`) before the statement is sent.
  - A value of `updateMany` on PostgreSQL: `{"value":"…","operator":"="}` could be written to the column. If you write such values, check the column.
  - A key of `updateMany` on SQLite and PostgreSQL: the row was not updated. MySQL updates it, as before; with `returning: true` the call now throws there too, since the row was missing from the keys it returned.
  - A key of `findById`: the row was not returned.
- Fixed: an SQL value such as `dbRaw()` for a column of `@column.json()` was written as the JSON `{"value":"…","operator":"="}` by `create`, `createMany`, `update` and `updateMany`, on every database. It is now written as SQL, as for the other columns (`updateMany` on PostgreSQL throws, as above). With `dbNull()`, every database got `{"value":"NULL","operator":"IS"}` in place of NULL. If you write such values, check the column.
- Fixed: what the `sql` tag makes (with `sql.ref()` and `sql.raw()`), given as a value, a key or a value of a condition (``[User.name, sql`UPPER('ada')`]``, ``[sql`${User.name} <> ?`, sql`UPPER('ada')`]``), was used as a text such as `{"_tag":"SqlFragment",…}` and was not run as SQL, on every database and without an error. It was written to the column, and `update` and `delete` with `<>` or `NOT IN` took rows that were not named. It now throws a `TypeError` (`what sql makes is no value: write it in the sql, or use dbRaw() (in '…')`) before the statement is sent. Use `dbRaw()` for SQL in the place of a value. What `sql` makes written in another `sql` (``sql`${User.name} <> ${sql`UPPER('ada')`}` ``) is unchanged. If you gave such values, check the columns written and the rows updated or deleted.
- Writing a list to a column of an array or JSON type, and a list in a condition (`[[User.id, [1, 2]]]` is `IN`), are unchanged.

## 1.2.30

- Fixed: a condition given `SKIP` inside `inSubquery`, `notInSubquery`, `exists` or `notExists` was not omitted, which changed the rows selected (PostgreSQL and MySQL). It is now omitted, as in other conditions, in reads, updates and deletes. A subquery whose conditions are all `SKIP` is a subquery without conditions.
- A `SKIP` placed inside a value (an element of a list of conditions, of a composite key or of the keys of `findById`, a value of an `sql` template, a parameter of `execute`, `query` or `withQuery`, or an element of a list that is written) now throws before the statement is sent, also where such a statement ran before. To omit a condition, write it only when there is a value, and build lists and parameters without `SKIP`.

## 1.2.29

- Two conditions of different kinds can be written on one column (`{ ...User.age.gt(1), ...User.age.lt(9) }`), and both apply.
- The objects the condition builders (`gt`, `in`, `isNull` and others) return have new keys (e.g. `{ age: … }` → `{ 'age > ?': … }`); how conditions are passed to `find` and the others is unchanged.
- Columns whose names start with `__` can be used in conditions.

## 1.2.28

- A request scope (`Middleware.run`, and each HTTP request on a Node HTTP server) holds one connection per pool: taken at the request's first statement, used by every later statement of the request — transactions included, one statement at a time — and given back at the end of the request. A pool the request does not use is not taken from.
- An HTTP application on a Node HTTP server (`http` / `https` and the frameworks on them) gets one connection per database per request without any line to add; the request holds it until its response closes, including when the client goes away. A response kept open (server-sent events, long polling) holds it until it closes.
- Once a request has used a database's writer (a transaction, `withWriter()`, a write), its later statements on that database stay on the writer to the end of the request. `useWriterAfterTransaction` and `writerStickyDuration` still decide the route before that.
- `acquireConnection()` inside a request returns the request's writer connection; its `release()` does nothing, and a transaction given it runs on that connection under the rules of a given connection.
- Two DB bases on the same pool share the request's connection: inside a transaction of one, the other's statements run on it and see the transaction's changes; a transaction of the other started there takes a connection of its own.
- On MySQL, taking the request's connection waits at most `timeout`, as on PostgreSQL.
- A `Middleware.run` inside a request that holds its connections uses that request's connections, given back at that request's end.
- A request holds its connection of each pool until its end, also while it waits for slow outside work: set every pool's `max` to at least the number of requests served at the same time.
- `closeAllPools()` inside a request first gives the request's connections back. Outside a request scope each statement takes its own connection, as before.
