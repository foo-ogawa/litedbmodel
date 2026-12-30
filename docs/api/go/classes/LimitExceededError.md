[API](../README.md) / LimitExceededError

# Struct: LimitExceededError

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)

LimitExceededError is the SHARED cross-language runaway-prevention contract (Phase E-2, epic #74;
Go port of src/scp/errors.ts LimitExceededError). Thrown post-fetch when a read / relation batch
returns MORE rows than the configured hard limit baked onto the artifact, so an accidental
missing-WHERE / N+1 pattern fails LOUD instead of loading an unbounded result.

Byte-for-byte mirror of the TS reference error shape (#99):
  - fields: Limit (the cap), Count (rows fetched — see LimitExceededContext), Context
    ("find"|"relation"), Model (the read model — for relation: the model that declares it),
    Relation (the relation name, "relation" context only);
  - message: `Query limit exceeded: <where> returned <count-phrase> records, but limit is <limit>.
    This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher limit or
    use pagination.` — "find" reports `more than <limit>` (N+1 fetch), "relation" reports
    `<count>`, the limit + 1.

NOT a SqlFailure: a runaway guard is a litedbmodel-level policy error, not a mapped driver failure,
and it carries no SQLITE_ code (so the SQLITE_-keyed driver-error mapping propagates it unchanged).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="limit"></a> `Limit` | `int` |  | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |
| <a id="count"></a> `Count` | `int` |  | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |
| <a id="context"></a> `Context` | [`LimitExceededContext`](../README.md#limitexceededcontext) |  | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |
| <a id="model"></a> `Model` | `string` | present ("" ⇒ absent, encoded "unknown" in the message) | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |
| <a id="relation"></a> `Relation` | `string` | relation context only ("" ⇒ absent) | [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go) |

## Methods

### Error()

```go
func (e *LimitExceededError) Error() string
```

Defined in: [errors.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/errors.go)


#### Returns

`string`

