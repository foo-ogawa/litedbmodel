[API](../README.md) / PostgresOptions

# Class: PostgresOptions

Defined in: [PostgresOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresOptions.php)

The PostgreSQL-only connection settings (the TS `DBConfig.postgres`). `ssl` connects over TLS only, whatever
`PGSSLMODE` says; without it libpq reads `PGSSLMODE` and its other environment variables.

## Constructors

### constructor

```php
public function __construct(?PostgresSsl $ssl = null)
```

Defined in: [PostgresOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresOptions.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ssl?` | `?`[`PostgresSsl`](../classes/PostgresSsl.md) | **Default** `null` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `ssl` (readonly) | `?`[`PostgresSsl`](../classes/PostgresSsl.md) |  | [PostgresOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresOptions.php) |

