[API](../README.md) / SqlFailure

# Struct: SqlFailure

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

SqlFailure is a mapped SCP failure: the SCP Kind, the honored bc Policy, the original SQLite
code, and a human message (errors.ts SqlFailure).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `Kind` | [`SqlFailureKind`](../README.md#sqlfailurekind) |  | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |
| <a id="policy"></a> `Policy` | `string` | bc PolicyKind: "fail" / "retry" / "continue" | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |
| <a id="sqlitecode"></a> `SqliteCode` | `string` |  | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |
| <a id="msg"></a> `Msg` | `string` |  | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |

## Methods

### Error()

```go
func (e *SqlFailure) Error() string
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)


#### Returns

`string`

***

### Unwrap()

```go
func (e *SqlFailure) Unwrap() error
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

Unwrap re-exposes the original wrapped driver error (Phase B / #83) so errors.As can reach a
concrete live-DB error type (*pgconn.PgError / *mysql.MySQLError) through the mapped SqlFailure —
keeping isRetryableTxError's typed SQLSTATE/errno classifier LOAD-BEARING (not dead code behind the
string fallback). Returns nil when no driver error was wrapped.

#### Returns

`error`

