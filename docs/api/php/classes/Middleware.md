[API](../README.md) / Middleware

# Class: Middleware

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The request / batch scope: `Middleware::run($fn)` runs `$fn` in a scope of its own — the middleware
registry is isolated for it and the connections its SQL checks out go back when it ends
({@see withMiddlewareScope()}). A batch wraps each unit of work in it.

## Methods

### run()

```php
public static function run(callable $fn): mixed
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Run `$fn` in a scope of its own and return its value.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fn` | `callable` |

#### Returns

`mixed`

