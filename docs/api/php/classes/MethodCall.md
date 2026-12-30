[API](../README.md) / MethodCall

# Class: MethodCall

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The argument a method hook of a kind gets from a generated method: its operation. It has the values the statement writes
({@see values()}, {@see set()}) and, after `$next`, the rows it gave ({@see rows()}, {@see setRows()}).

## Constructors

### constructor

```php
public function __construct(string $columns = '', string $name = '', string $places = '', array $params = [], ?array $parts = null, bool $rowless = false)
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `columns?` | `string` | the names of the model's columns, joined with `,`, as the generated method passes them. **Default** `''` |
| `name?` | `string` | the model with the kind: `User.create` **Default** `''` |
| `places?` | `string` | where the values of the columns are, as the emitter wrote them (`places` of src/scp/emit/emitter.ts) **Default** `''` |
| `params?` | `array` | **Default** `[]` |
| `parts?` | `?array` | **Default** `null` |
| `rowless?` | `bool` | the statement gives no rows a hook could replace **Default** `false` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="conditions"></a> `conditions` | `array` | **Var** list<array{0: string, 1: list<mixed>}> the conditions the hooks added, `[sql, params]` each, in order. | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |

## Methods

### hasColumn()

```php
public function hasColumn(string $name): bool
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Whether the model has the column `$name` — a whole name of the ones the generated method passes, so `"id"` is
not `"tenant_id"`. It reads them where they are and builds nothing.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `name` | `string` |

#### Returns

`bool`

***

### values()

```php
public function values(string $column): ?array
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The values the write gives `$column`: one for a create or an update, and one for each record of a createMany or an
updateMany. `null` when the statement has no value of it: it does not write the column, or writes SQL to it.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `string` |

#### Returns

`?array`

|null

***

### set()

```php
public function set(string $column, ...$values): void
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Give `$column` other values, before `$next`: one for every record, or as many as there are records. A value is what
{@see WhereCall::where()} binds: a time and a JSON document are text, and bytes are base64. It throws, and nothing is sent,
when the statement does not write the column or the value cannot be another one: SQL, a key of an updateMany, a column some
records leave out, or a value MySQL gives the primary keys back by.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `string` |
| `...values` | `mixed` |

#### Returns

`void`

***

### rows()

```php
public function rows(): array
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The rows the statement gave, after `$next`: those of a read, the primary keys of a write with `returning`, and for a
count one row with the column `count`.

#### Returns

`array`

***

### setRows()

```php
public function setRows(array $rows): void
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Give the caller `$rows` in place of the statement's own, after `$next` or without it. It throws when the caller gets no
rows of the statement: a write without `returning`, and a create on MySQL that gives back a key it was given.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `array` |

#### Returns

`void`

