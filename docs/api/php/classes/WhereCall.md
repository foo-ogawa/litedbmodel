[API](../README.md) / WhereCall

# Class: WhereCall

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

{@see MethodCall} of an operation that has a WHERE (every kind but `create` / `createMany`).

## Extends

- [`MethodCall`](../classes/MethodCall.md)

## Methods

### where()

```php
public function where(string $sql, ...$params): void
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Add `$sql` (a `?` for each of `$params`) to the statement's WHERE, joined with `AND`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `string` |
| `...params` | `mixed` |

#### Returns

`void`

