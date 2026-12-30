[API](../README.md) / Leaves

# Class: Leaves

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

litedbmodel v2 SCP — the op-INDEPENDENT leaf transport (#141), PHP port of `src/scp/leaves.ts`
and the twin of the python `litedbmodel_runtime.leaves`.

The op-agnostic (NOT per-op) leaves a bc `php-native` module calls DIRECTLY as static methods of this class
(`--leaf-transport-import 'LiteDbModel\Runtime\Leaves'`), with their declared arguments in order — the SAME
contract the rust/go typed-native runners call. A failure is an exception: the generated module applies the
node's policy Kind to it. PHP's native value model is the plain `\stdClass` record (the runtime `execute` seam
returns `PDO::FETCH_OBJ` rows), so a record needs no conversion.

  - `query` (a read), `writeSQL` (a write: the number of rows written) and `writeReturning` (a write: the rows it
    wrote) build the statement from its parts ({@see statement()}), render `?`→dialect placeholders, bind params
    ({@see bindParams()}), and run it through the central execute/run seam — the ONLY driver contact. `opts->guard`
    is a statement's row cap ({@see LimitExceededError::check}). The rows are read by the function the generated
    module gives, once, by the positions of its columns.
  - `runSQL` — `DBModel::execute`: a raw statement through {@see rawExecute()}, the number of its rows.
  - `distinct` / `tuples` / `attach` — the relation key set and the in-memory grouping ({@see Grouping}).
  - `first` / `one` / `concat` / `batches` / `now` / `dateText` / `likeText` / `pageCount` / `jsonText` — the values a statement's result or
    params are made of.

The generated module takes no driver argument, so a statement leaf resolves the execution context and the
dialect from the AMBIENT binding a caller opens with {@see Leaves::withTransport()} around its calls (the
php form of go's `BindLeafTransport` / rust's `with_ambient_context`; one request = one php process, so a
static slot is the request scope). It resolves the AMBIENT tx-scoped ctx pinned for the bound ctx's owner
({@see currentContext()}) first so every statement inside a `withTransaction` scope of the tx's own
database runs on the tx-OWNED connection (a statement naming a DIFFERENT database is rejected) (the tx
boundary is the runtime's BEGIN/COMMIT/ROLLBACK, never baked into the generated runner); outside a tx it
falls back to the bound ctx.

## Methods

### withTransport()

```php
public static function withTransport(PDO|ExecutionContext $driverOrCtx, string $dialect, callable $fn): mixed
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

Run `$fn` — calls of a bc `php-native` module's entries — with the leaf transport bound to
`$driverOrCtx` (a raw `\PDO`, or an {@see ExecutionContext} whose routing / middleware / named-DB
registry then resolve per statement) and `$dialect`. The prior binding is restored on exit, so scopes
nest.

The call is also the request scope of the connections ({@see ConnectionScope}): the first statement on a
pool checks out one connection, every later statement and transaction on that pool runs on it, and it
goes back when the outermost scope ends. {@see withMiddlewareScope()} opens the same scope, and a
`withTransport` inside it, or inside another `withTransport`, joins it. Once a scope has used a
database's writer, that database's reads stay on the writer until the scope ends.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `driverOrCtx` | `PDO\|`[`ExecutionContext`](../classes/ExecutionContext.md) |
| `dialect` | `string` |
| `fn` | `callable` |

#### Returns

`mixed`

***

### bound()

```php
public static function bound(): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The ambient binding — else the {@see DBModel::setConfig()} configuration — or a LOUD failure: a
statement with no execution context has no connection to run on, and there is nothing else to fall
back to.

#### Returns

`array`

***

### executeSQL()

```php
public static function executeSQL(string $sql, array $params, string $call = '', string $lead = '', int $at = 0, int $paramsAt = 0, ?stdClass $opts = null): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `executeSQL` leaf, a READ: build the statement from `sql` and `opts->parts`, run it through the central
{@see execute()} seam and return its rows. `call` / `lead` / `at` / `paramsAt` are the method hooks' constants
({@see hooked()}). A driver failure throws {@see SqlFailure}.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params` | `array` |  |
| `call?` | `string` | **Default** `''` |
| `lead?` | `string` | **Default** `''` |
| `at?` | `int` | **Default** `0` |
| `paramsAt?` | `int` | **Default** `0` |
| `opts?` | `?stdClass` | **Default** `null` |

#### Returns

`array`

***

### query()

```php
public static function query(string $sql, array $params, string $call, string $lead, int $at, int $paramsAt, ?stdClass $opts, array $fields, callable $read): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `query` leaf, a READ whose rows `$read` makes the declared classes of: {@see executeSQL()}, and then `$read`,
once, with the rows as lists of cells and the position of each of `$fields['columns']` in them (null: the
statement has no such column). A list the statement does not give, a relation read after it, is empty:
{@see attach()} fills it in.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `string` |
| `params` | `array` |
| `call` | `string` |
| `lead` | `string` |
| `at` | `int` |
| `paramsAt` | `int` |
| `opts` | `?stdClass` |
| `fields` | `array` |
| `read` | `callable` |

#### Returns

`array`

***

### loadedOneKeyed()

```php
public static function loadedOneKeyed(object $parent, string $name, array $children, $key): object
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `loadedOneKeyed` leaf: the relation of the one row a method read, whose key is `$key`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `parent` | `object` |
| `name` | `string` |
| `children` | `array` |
| `key` | `mixed` |

#### Returns

`object`

***

### loadedManyKeyed()

```php
public static function loadedManyKeyed(array $parents, string $name, array $children, array $childKeys, array $keys): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `loadedManyKeyed` leaf: the relation of the rows a method read together, for `$keys`. `$childKeys` is the key each
child is of.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `parents` | `array` |
| `name` | `string` |
| `children` | `array` |
| `childKeys` | `array` |
| `keys` | `array` |

#### Returns

`array`

***

### held()

```php
public static function held(object $row, string $name, $key, array $fields, callable $read): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `held` leaf: the children a method has read for `$row`, of `$key`, which are made already.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `row` | `object` |
| `name` | `string` |
| `key` | `mixed` |
| `fields` | `array` |
| `read` | `callable` |

#### Returns

`array`

***

### queryRows()

```php
public static function queryRows(string $sql, array $params, string $call, string $lead, int $at, int $paramsAt, ?stdClass $opts, array $fields, callable $read): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `queryRows` leaf: {@see query()} for rows with relations, whose class has a static `_join(list<self> $rows, RowGroup
$group)`. They share what they were read as for {@see RowGroup::related()}.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `string` |
| `params` | `array` |
| `call` | `string` |
| `lead` | `string` |
| `at` | `int` |
| `paramsAt` | `int` |
| `opts` | `?stdClass` |
| `fields` | `array` |
| `read` | `callable` |

#### Returns

`array`

***

### writeReturning()

```php
public static function writeReturning(string $sql, array $params, ?stdClass $keys, string $call, string $lead, int $at, int $paramsAt, ?stdClass $opts, array $fields, callable $read): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `writeReturning` leaf: {@see writeReturningSQL()}, whose rows `$read` makes the declared classes of, as those of
{@see query()}.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `string` |
| `params` | `array` |
| `keys` | `?stdClass` |
| `call` | `string` |
| `lead` | `string` |
| `at` | `int` |
| `paramsAt` | `int` |
| `opts` | `?stdClass` |
| `fields` | `array` |
| `read` | `callable` |

#### Returns

`array`

***

### writeSQL()

```php
public static function writeSQL(string $sql, array $params, string $call = '', string $lead = '', int $at = 0, int $paramsAt = 0, ?stdClass $opts = null): int
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `writeSQL` leaf: run the write through the central {@see run()} seam and return the number of rows it wrote.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params` | `array` |  |
| `call?` | `string` | **Default** `''` |
| `lead?` | `string` | **Default** `''` |
| `at?` | `int` | **Default** `0` |
| `paramsAt?` | `int` | **Default** `0` |
| `opts?` | `?stdClass` | **Default** `null` |

#### Returns

`int`

***

### writeReturningSQL()

```php
public static function writeReturningSQL(string $sql, array $params, ?stdClass $keys, string $call = '', string $lead = '', int $at = 0, int $paramsAt = 0, ?stdClass $opts = null): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `writeReturningSQL` leaf: run the write through the row seam and return the rows it wrote — those of its
RETURNING (`keys` null), or, on MySQL, which has no RETURNING, what `keys` (the TS `_WrittenKeys`) says: the
primary keys of its rows ({@see MysqlReturning}).

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params` | `array` |  |
| `keys` | `?stdClass` |  |
| `call?` | `string` | **Default** `''` |
| `lead?` | `string` | **Default** `''` |
| `at?` | `int` | **Default** `0` |
| `paramsAt?` | `int` | **Default** `0` |
| `opts?` | `?stdClass` | **Default** `null` |

#### Returns

`array`

***

### writable()

```php
public static function writable(string $call, ?string $db = null): int
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `writable` leaf: it fails where a write does, outside a transaction.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `call` | `string` |  |
| `db?` | `?string` | **Default** `null` |

#### Returns

`int`

***

### takeLock()

```php
public static function takeLock(string $sql, ?string $db = null): int
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `takeLock` leaf: it runs `$sql`, which takes the lock a read of SQLite asks for, inside a transaction.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `db?` | `?string` | **Default** `null` |

#### Returns

`int`

***

### runSQL()

```php
public static function runSQL(string $sql, array $params, ?string $db = null): int
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `runSQL` leaf (`DBModel.execute` in a declaration): the number of its rows, which it drops.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params` | `array` |  |
| `db?` | `?string` | **Default** `null` |

#### Returns

`int`

***

### runInTransaction()

```php
public static function runInTransaction(callable $body, ?string $db = null, ?stdClass $options = null): mixed
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `transaction` leaf: {@see DBModel::transaction()} on the connection named `db` (`null` ⇒ the default) with
the options the record sets, returning what `$body` returns. A failure of `$body` is thrown as it is.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `body` | `callable` |  |
| `db?` | `?string` | **Default** `null` |
| `options?` | `?stdClass` | **Default** `null` |

#### Returns

`mixed`

***

### runWithWriter()

```php
public static function runWithWriter(callable $body, ?string $db = null): mixed
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `withWriter` leaf: {@see withWriter()} of the connection named `db` (`null` ⇒ the default), returning
what `$body` returns.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `body` | `callable` |  |
| `db?` | `?string` | **Default** `null` |

#### Returns

`mixed`

***

### distinct()

```php
public static function distinct(array $keys): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `distinct` leaf: the keys, each once, without null.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `keys` | `array` |

#### Returns

`array`

***

### keysToMatch()

```php
public static function keysToMatch(array $keys, array $childKeys, bool $always): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `keysToMatch` leaf ({@see Grouping::keysToMatch()}).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `keys` | `array` |
| `childKeys` | `array` |
| `always` | `bool` |

#### Returns

`array`

***

### withEqualKeys()

```php
public static function withEqualKeys(array $children, array $childKeys, array $asked, array $equal): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `withEqualKeys` leaf: each child after its key ({@see Grouping::withEqualKeys()}). One without a key is of none.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `children` | `array` |
| `childKeys` | `array` |
| `asked` | `array` |
| `equal` | `array` |

#### Returns

`array`

>

***

### tuples()

```php
public static function tuples(array $keys): string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `tuples` leaf: composite keys as a statement takes them, the JSON list of their tuples. A key of more than two
values is a pair whose `b` is one.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `keys` | `array` |

#### Returns

`string`

***

### firsts()

```php
public static function firsts(array $keys): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `firsts` leaf: the first value of each composite key, the array of a column as PostgreSQL takes them.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `keys` | `array` |

#### Returns

`array`

***

### seconds()

```php
public static function seconds(array $keys): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `seconds` leaf: the second value of each composite key, a pair of a key of more than two values.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `keys` | `array` |

#### Returns

`array`

***

### first()

```php
public static function first(array $rows): mixed
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `first` leaf: the first row, or `null` when there is none.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `array` |

#### Returns

`mixed`

***

### one()

```php
public static function one(array $rows): mixed
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `one` leaf: the first row; with none, {@see \OutOfRangeException}.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `array` |

#### Returns

`mixed`

***

### concat()

```php
public static function concat(array $lists): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `concat` leaf: the rows of every list, one list after another; ONE list is returned as it is, none is `[]`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `lists` | `array` |

#### Returns

`array`

***

### batches()

```php
public static function batches(array $rows, array $by, int $size): array
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `batches` leaf: `rows` in runs of `size` (`0` ⇒ one run), each split by `by`, a number for each row, in the order
they first appear: `{a, b}`, the first row of each, and its rows. A negative number splits with its neighbours only.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `array` |
| `by` | `array` |
| `size` | `int` |

#### Returns

`array`

***

### now()

```php
public static function now(): string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `now` leaf: the current time in UTC, as ISO 8601 text with milliseconds and `Z`.

#### Returns

`string`

***

### dateText()

```php
public static function dateText(string $time, string $form): string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `dateText` leaf: `time` (ISO 8601 text) as `localDate` / `utcDate` (`YYYY-MM-DD`) or `localTime` (`YYYY-MM-DD HH:MM:SS.mmm`).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `time` | `string` |
| `form` | `string` |

#### Returns

`string`

***

### pageCount()

```php
public static function pageCount(string $clause, int $count): int
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `pageCount` leaf: `count`, the value of a `LIMIT` or an `OFFSET` (`clause`): a negative one fails, before its statement is sent.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `clause` | `string` |
| `count` | `int` |

#### Returns

`int`

***

### fractionKey()

```php
public static function fractionKey(?string $text): ?string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `fractionKey` leaf: the text of a DECIMAL or a time in a key, as the database compares it: without the zeros its
column writes at the end of the fraction. A column of a row may be null.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `text` | `?string` |

#### Returns

`?string`

***

### numberText()

```php
public static function numberText(float $value): string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `numberText` leaf: a number as JavaScript writes it.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `float` |

#### Returns

`string`

***

### numeral()

```php
public static function numeral(string $text): string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `numeral` leaf: `$text`, given for a DECIMAL column, as it is. One that writes no number fails: MySQL and SQLite
would take it for another value.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `text` | `string` |

#### Returns

`string`

***

### hexText()

```php
public static function hexText(string $text): string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `hexText` leaf: the bytes of a base64 text, in hex.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `text` | `string` |

#### Returns

`string`

***

### likeText()

```php
public static function likeText(string $text, bool $front, bool $back): string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `likeText` leaf: `\` before each `%`, `_` and `\`, then `%` before it when `front` and after it when `back`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `text` | `string` |
| `front` | `bool` |
| `back` | `bool` |

#### Returns

`string`

***

### jsonText()

```php
public static function jsonText($value, string $omit): string
```

Defined in: [Leaves.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Leaves.php)

The `jsonText` leaf: `value` as the text of a JSON document, without the fields of `omit` (paths, joined with `,`)
that are `null`. The generated module made `value` for this call, so they are taken out of it.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `mixed` |
| `omit` | `string` |

#### Returns

`string`

