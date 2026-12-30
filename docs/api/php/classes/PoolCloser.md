[API](../README.md) / PoolCloser

# Class: PoolCloser

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

A pool CLOSER — closes a pool's underlying connection(s) (PHP: drop the last \PDO ref via the holder).

## Constructors

### constructor

```php
public function __construct(callable $close)
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

A closer that runs `$close`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `close` | `callable` |

## Methods

### \_\_invoke()

```php
public function __invoke(): void
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

Close the pool.

#### Returns

`void`

