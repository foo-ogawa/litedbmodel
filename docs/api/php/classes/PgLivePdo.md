[API](../README.md) / PgLivePdo

# Class: PgLivePdo

Defined in: [LiveDb.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LiveDb.php)

A `\PDO` that rewrites Postgres `$N` placeholders to `?` before the real driver sees them.
Render numbers `$1..$N` left-to-right, so a plain positional `?` swap preserves bind order.

## Extends

- `PDO`

## Methods

### prepare()

```php
public function prepare(string $query, array $options = []): PDOStatement|false
```

Defined in: [LiveDb.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LiveDb.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `query` | `string` |  |
| `options?` | `array` | **Default** `[]` |

#### Returns

`PDOStatement|false`

***

### exec()

```php
public function exec(string $statement): int|false
```

Defined in: [LiveDb.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LiveDb.php)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `statement` | `string` |

#### Returns

`int|false`

