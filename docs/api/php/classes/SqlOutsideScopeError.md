[API](../README.md) / SqlOutsideScopeError

# Class: SqlOutsideScopeError

Defined in: [SqlOutsideScopeError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlOutsideScopeError.php)

A SQL statement issued outside a request scope in a SAPI that opens none, such as `cli`: its connections and the mark
that it used a writer would be left to the next unit of work. Open the scope with one line around each unit of work:
`Middleware::run($fn)` (or
`Leaves::withTransport($ctx, $dialect, $fn)`). Carries a stable `kind`, like {@see WriteOutsideTransactionError}.

## Extends

- `RuntimeException`

## Constructors

### constructor

```php
public function __construct()
```

Defined in: [SqlOutsideScopeError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlOutsideScopeError.php)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `KIND` (static readonly) | `'sql_outside_scope'` |  | [SqlOutsideScopeError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlOutsideScopeError.php) |
| <a id="kind"></a> `kind` (readonly) | `string` |  | [SqlOutsideScopeError.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlOutsideScopeError.php) |

