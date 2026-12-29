[API](../README.md) / MysqlOptions

# Class: MysqlOptions

Defined in: [MysqlOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlOptions.php)

The MySQL-only connection security settings (the TS `DBConfig.mysql2`). `ssl` connects over TLS, and a
server without TLS fails the connection. `serverPublicKey` is the path of the server's trusted RSA public
key (PEM), which encrypts the password of a connection without TLS. `allowPublicKeyRetrieval` lets the
driver ask the server for that key: mysqlnd does so whenever it needs the key and cannot be told not to,
so null and true are that, and false is refused unless `ssl` or `serverPublicKey` keeps it from asking.

## Constructors

### constructor

```php
public function __construct(?MysqlSsl $ssl = null, ?string $serverPublicKey = null, ?bool $allowPublicKeyRetrieval = null)
```

Defined in: [MysqlOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlOptions.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ssl?` | `?`[`MysqlSsl`](../classes/MysqlSsl.md) | **Default** `null` |
| `serverPublicKey?` | `?string` | **Default** `null` |
| `allowPublicKeyRetrieval?` | `?bool` | **Default** `null` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `ssl` (readonly) | `?`[`MysqlSsl`](../classes/MysqlSsl.md) |  | [MysqlOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlOptions.php) |
| <a id="serverpublickey"></a> `serverPublicKey` (readonly) | `?string` |  | [MysqlOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlOptions.php) |
| <a id="allowpublickeyretrieval"></a> `allowPublicKeyRetrieval` (readonly) | `?bool` |  | [MysqlOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlOptions.php) |

