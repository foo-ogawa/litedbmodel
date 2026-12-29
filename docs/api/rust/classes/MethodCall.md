[API](../README.md) / MethodCall

# Struct: MethodCall

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The one argument a method hook of a generated method gets (`args[0]`): the operation's model, its
kind, the conditions the hook adds, the values the statement writes and the rows it gave. A create and a create_many have
no WHERE: adding a condition
to one fails it.

## Methods

### model()

```rust
pub fn model(&self) -> &str
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The name of the model the operation is on.

#### Returns

`&str`

***

### kind()

```rust
pub fn kind(&self) -> MethodKind
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The kind of the operation.

#### Returns

[`MethodKind`](../README.md#methodkind)

***

### has\_column()

```rust
pub fn has_column(&self, name: &str) -> bool
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Does the model have the column `name`? It reads the names the generated method passes, and builds
nothing.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `name` | `&str` |

#### Returns

`bool`

***

### where\_()

```rust
pub fn where_(&self, cond: &str, params: Vec<Value>)
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Add a condition to the WHERE of the statement, joined with AND; `?` binds `params` in order.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `cond` | `&str` |
| `params` | `Vec<`[`Value`](../README.md#value)`>` |

***

### values()

```rust
pub fn values(&self, column: &str) -> Option<Vec<Value>>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The values the write gives `column`: one for a create or an update, and one for each record of a create_many or an
update_many. `None` when the statement has no value of it: it does not write the column, or writes SQL to it.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `&str` |

#### Returns

`Option<Vec<`[`Value`](../README.md#value)`>>`

***

### set()

```rust
pub fn set(&self, column: &str, values: Vec<Value>)
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Give `column` other values, before `next`: one for every record, or as many as there are records. A value is what
[`MethodCall::where_`] binds: a time and a JSON document are text, and bytes are base64. The operation fails, with nothing sent, when the
statement does not write the column or the value cannot be another one: SQL, a key of an update_many, a column some
records leave out, or a value MySQL gives the primary keys back by.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `&str` |
| `values` | `Vec<`[`Value`](../README.md#value)`>` |

***

### rows()

```rust
pub fn rows(&self) -> Vec<Row>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The rows the statement gave, after `next`: those of a read, the primary keys of a write with `returning`, and for a
count one row with the column `count`.

#### Returns

`Vec<`[`Row`](../classes/Row.md)`>`

***

### set\_rows()

```rust
pub fn set_rows(&self, rows: Vec<Row>)
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Give the caller `rows` in place of the statement's own, after `next` or without it. The operation fails when its caller
gets no rows of the statement: a write without `returning`, and a create on MySQL that gives back a key it was given.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `Vec<`[`Row`](../classes/Row.md)`>` |

