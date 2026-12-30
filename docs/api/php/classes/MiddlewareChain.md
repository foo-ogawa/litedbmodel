[API](../README.md) / MiddlewareChain

# Class: MiddlewareChain

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The ordered middleware chain a ctx carries (§4). {@see wrap()} folds the middlewares around
`$next` (the connection-resolve + execute terminal). An EMPTY chain is a pure passthrough — `wrap`
returns `$next($sql, $params)` verbatim, so an unregistered chain is byte-identical. ONE shape
serves both the read (`Rows`) and write (`RunInfo`) seams.

## Phase D (#96): the stack is resolved by a SOURCE at EACH `wrap`, not captured at construction

The chain is built EITHER with a fixed stack (Phase A: `[]` ⇒ passthrough) OR — the Phase D
default the backward-compat factories now use — with a {@see MiddlewareStackSource} closure that
resolves the CURRENT SQL-level middlewares at wrap time. That mirrors the TS reference: a
middleware `registerMiddleware`'d AFTER the ctx was built (the normal register-then-query order)
is still seen, and the per-scope registry override ({@see withMiddlewareScope()}) is honored.
Empty source ⇒ still a byte-identical passthrough (the conformance/livedb runners register none).

## Constructors

### constructor

```php
public function __construct(callable|array $stackOrSource = [])
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The SQL-level middlewares a statement goes through, in order.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `stackOrSource?` | `callable\|array` | **Default** `[]` |

## Methods

### isEmpty()

```php
public function isEmpty(): bool
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Is the chain empty RIGHT NOW (⇒ this `wrap` is a guaranteed passthrough)?

#### Returns

`bool`

***

### wrap()

```php
public function wrap(string $sql, array $params, callable $next): mixed
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Fold the chain around `$next`, then invoke it. Empty ⇒ `$next($sql, $params)` verbatim. The
stack is resolved from the source at wrap time, then folded LAST→FIRST so index 0 (the
first-registered middleware) ends up the OUTERMOST wrapper (§order, the 5-language contract).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `string` |
| `params` | `array` |
| `next` | `callable` |

#### Returns

`mixed`

