[API](../README.md) / MethodCall

# Struct: MethodCall

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MethodCall is the one argument a method hook of a generated method gets: the operation's context, its
model, its kind, the conditions the hook adds, the values the statement writes and the rows it gave. A create and a
createMany have no WHERE: adding a
condition to one fails it.

## Methods

### Context()

```go
func (c *MethodCall) Context() context.Context
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

Context is the context the generated method was called with.

#### Returns

`context.Context`

***

### HasColumn()

```go
func (c *MethodCall) HasColumn(name string) bool
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

HasColumn reports whether the model has the column name. It reads the names the generated method
passes, and builds nothing.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `name` | `string` |

#### Returns

`bool`

***

### Kind()

```go
func (c *MethodCall) Kind() MethodKind
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

Kind is the kind of the operation.

#### Returns

[`MethodKind`](../README.md#methodkind)

***

### Model()

```go
func (c *MethodCall) Model() string
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

Model is the name of the model the operation is on.

#### Returns

`string`

***

### Rows()

```go
func (c *MethodCall) Rows() Rows
```

Defined in: [method_values.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/method_values.go)

Rows are the rows the statement gave, after next: those of a read, the primary keys of a write with returning, and for a
count one row with the column count.

#### Returns

[`Rows`](../classes/Rows.md)

***

### Set()

```go
func (c *MethodCall) Set(column string, values ...any)
```

Defined in: [method_values.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/method_values.go)

Set gives a column other values, before next: one for every record, or as many as there are records. A value is what
[MethodCall.Where] binds: a time and a JSON document are text, and bytes are base64. The operation fails, with nothing sent,
when the statement
does not write the column or the value cannot be another one: SQL, a key of an updateMany, a column some records leave
out, or a value MySQL gives the primary keys back by.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `string` |
| `...values` | `...any` |

***

### SetRows()

```go
func (c *MethodCall) SetRows(rows Rows)
```

Defined in: [method_values.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/method_values.go)

SetRows gives the caller rows ([NewRows]) in place of the statement's own, after next or without it. The operation fails when
its caller gets no rows of the statement: a write without returning, and a create on MySQL that gives back a key it was given.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | [`Rows`](../classes/Rows.md) |

***

### Values()

```go
func (c *MethodCall) Values(column string) (values []any, ok bool)
```

Defined in: [method_values.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/method_values.go)

Values are the values the write gives a column: one for a create or an update, and one for each record of a createMany or
an updateMany. ok is false when the statement has no value of it: it does not write the column, or writes SQL to it.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `string` |

#### Returns

`([]any, bool)`

***

### Where()

```go
func (c *MethodCall) Where(cond string, args ...any)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

Where adds a condition to the WHERE of the statement, joined with AND; `?` binds args in order.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `cond` | `string` |
| `...args` | `...any` |

