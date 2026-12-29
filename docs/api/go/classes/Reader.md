[API](../README.md) / Reader

# Struct: Reader

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Reader reads one row, a column by its number in the [Field] list. It is valid until the next row is read.

## Methods

### At()

```go
func (r *Reader) At(i int, key int) Reader
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

At is element key of the list [Reader.List] read last in field i: its only field.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `i` | `int` |
| `key` | `int` |

#### Returns

`Reader`

***

### Bool()

```go
func (r *Reader) Bool(i int) (bool, int)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Bool reads a boolean, which MySQL and SQLite have as 0 / 1.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `i` | `int` |

#### Returns

`(bool, int)`

***

### Describe()

```go
func (r *Reader) Describe(i int) (kind string, text string)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Describe is the type of the value in field i, and the value as text, for the failure of a [WrongType].

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `i` | `int` |

#### Returns

`(string, string)`

***

### Float()

```go
func (r *Reader) Float(i int) (float64, int)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Float reads a number.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `i` | `int` |

#### Returns

`(float64, int)`

***

### Int()

```go
func (r *Reader) Int(i int) (int64, int)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Int reads an integer. A whole number the driver has as a float is one, and so are the digits of one: a sum of PostgreSQL
and MySQL is a decimal.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `i` | `int` |

#### Returns

`(int64, int)`

***

### List()

```go
func (r *Reader) List(i int) (int, int)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

List reads a PostgreSQL array, or on SQLite and MySQL, which have none, the text of a JSON list: its length. [Reader.At]
reads its elements.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `i` | `int` |

#### Returns

`(int, int)`

***

### Text()

```go
func (r *Reader) Text(i int) (string, int)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

Text reads a text: a time as the database prints it.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `i` | `int` |

#### Returns

`(string, int)`

