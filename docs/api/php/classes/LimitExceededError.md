[API](../README.md) / LimitExceededError

# Class: LimitExceededError

Defined in: [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php)

litedbmodel v2 SCP — the SHARED cross-language runaway-prevention error (PHP port of the
TS reference `LimitExceededError` in src/scp/errors.ts; Phase E-2, epic #74; #103).

Thrown by the PHP runtime post-fetch guard when a top-level read (`context: 'find'`) or a
hasMany relation batch (`context: 'relation'`) returns MORE rows than the hard limit BAKED
onto the generated code (`RelationOp.hardLimit`), so an accidental missing-
WHERE / N+1 pattern fails LOUD instead of loading an unbounded result. There is NO config
surface — the cap is read from the JSON artifact ONLY (mirror of the TS reference and the
rust/go/py ports).

NOT a {@see SqlFailure}: a runaway guard is a litedbmodel-level policy error, not a mapped
driver failure, and it carries no `SQLITE_*` code — so `Runtime::reErrorToSqlFailure`
(which re-maps ONLY messages carrying a `SQLITE_*` tag) propagates it unchanged.

## Byte-identical error contract (mirror of errors.ts)
  - fields: `limit` (the cap), `count` (rows fetched), `context` (`'find'` | `'relation'`),
    `model` (the read model — for `relation`, the model that declares it), `relation`
    (the relation name; `'relation'` context only);
  - message: `Query limit exceeded: <where> returned <count-phrase> records, but limit is
    <limit>. This usually indicates a missing WHERE clause or an N+1 query pattern. Set a
    higher limit or use pagination.` — `find` → `<where>` = `find() on <model>`, count-phrase
    `more than <limit>` (the `LIMIT hardLimit + 1` N+1 fetch only KNOWS the total exceeds the
    cap); `relation` → `<where>` = `relation '<relation>' on <model>`, count-phrase
    `<count>`, the cap + 1 (the read stops there too).

## Extends

- `RuntimeException`

## Constructors

### constructor

```php
public function __construct(int $limit, int $count, string $context, ?string $model = null, ?string $relation = null)
```

Defined in: [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php)

A read returned more rows than its hard limit.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `limit` | `int` | the configured hard-limit cap. |
| `count` | `int` | rows fetched. `find`: the `LIMIT hardLimit + 1` fetch size |
| `context` | `string` | `'find'` \| `'relation'`. |
| `model?` | `?string` | the read model (`find`) / the model that declares the relation (`relation`). **Default** `null` |
| `relation?` | `?string` | the relation name (`'relation'` context only). **Default** `null` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="name"></a> `NAME` (static readonly) | `'LimitExceededError'` | The error name mirrored across the ports (matches the TS `Error.name`). | [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php) |
| <a id="limit"></a> `limit` (readonly) | `int` |  | [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php) |
| <a id="count"></a> `count` (readonly) | `int` |  | [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php) |
| <a id="context"></a> `context` (readonly) | `string` |  | [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php) |
| <a id="model"></a> `model` (readonly) | `?string` |  | [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php) |
| <a id="relation"></a> `relation` (readonly) | `?string` |  | [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php) |

## Methods

### check()

```php
public static function check(int $limit, int $count, string $context, ?string $model = null, ?string $relation = null): void
```

Defined in: [LimitExceededError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LimitExceededError.php)

The SHARED post-fetch runaway check (SSoT) — the ONE `count > limit ⇒ throw` primitive the
relation-context guard (the `guard` control field the emitter bakes) calls, so no path re-implements the
comparison or the error assembly (PHP port of the python `LimitExceededError.check` / rust
`LimitExceededError::check` / go `CheckLimit` SSoT). Returns (no-op) when within the cap;
throws otherwise. `find`-context reads run their own node-matching guard inline
({@see StaticBundle}) — the same asymmetry as the python port.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `limit` | `int` |  |
| `count` | `int` |  |
| `context` | `string` |  |
| `model?` | `?string` | **Default** `null` |
| `relation?` | `?string` | **Default** `null` |

#### Returns

`void`

