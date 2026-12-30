[API](../README.md) / BehaviorError

# Struct: BehaviorError

Defined in: [wire/wire.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/wire/wire.go)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="code"></a> `Code` | `string` |  | [wire/wire.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/wire/wire.go) |
| <a id="message"></a> `Message` | `string` |  | [wire/wire.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/wire/wire.go) |
| <a id="detail"></a> `Detail` | `*`[`ErrorDetail`](../classes/ErrorDetail.md) |  | [wire/wire.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/wire/wire.go) |
| <a id="cause"></a> `Cause` | `error` |  | [wire/wire.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/wire/wire.go) |

## Methods

### Error()

```go
func (e *BehaviorError) Error() string
```

Defined in: [wire/wire.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/wire/wire.go)

#### Returns

`string`

***

### FailureCode()

```go
func (e *BehaviorError) FailureCode() string
```

Defined in: [wire/wire.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/wire/wire.go)

FailureCode exposes the stable failure code (byte-equal to run_behavior) WITHOUT a bc-runtime type:
a caller that wants the code type-asserts the small interface { FailureCode() string } rather than a
bc failure type — keeping the generated code runtime-free while a harness can still read the code.

#### Returns

`string`

***

### Unwrap()

```go
func (e *BehaviorError) Unwrap() error
```

Defined in: [wire/wire.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/wire/wire.go)

#### Returns

`error`

