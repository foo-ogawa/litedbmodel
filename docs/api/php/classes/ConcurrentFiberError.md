[API](../README.md) / ConcurrentFiberError

# Class: ConcurrentFiberError

Defined in: [ConcurrentFiberError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConcurrentFiberError.php)

A Fiber stopped (`Fiber::suspend()`) in a transaction, a `withWriter` or a request scope (`Middleware::run`,
`Leaves::withTransport`), and a statement or another of these came from elsewhere before it went on: that would run in what
the Fiber has open, and be saved or undone with it. Or the Fiber went on after what it was in had ended. Nothing is sent to
the database. A process serves one request at a time. Carries a stable `kind`, like {@see WriteOutsideTransactionError}.

## Extends

- `RuntimeException`

## Constructors

### constructor

```php
public function __construct(string $open, bool $ended = false)
```

Defined in: [ConcurrentFiberError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConcurrentFiberError.php)

`$open` is what the Fiber has open; `$ended`: what that was opened in has ended.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `open` | `string` |  |
| `ended?` | `bool` | **Default** `false` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `KIND` (static readonly) | `'concurrent_fiber'` |  | [ConcurrentFiberError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConcurrentFiberError.php) |
| <a id="kind"></a> `kind` (readonly) | `string` |  | [ConcurrentFiberError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConcurrentFiberError.php) |

