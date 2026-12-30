[API](../README.md) / MysqlSsl

# Class: MysqlSsl

Defined in: [MysqlSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlSsl.php)

The TLS of a MySQL connection (the TS `mysql2.ssl`). `ca` / `cert` / `key` are PEM file paths: `ca` signs
the server's certificate (null ⇒ the system's roots), `cert` and `key` are the client's.

`rejectUnauthorized: false` checks nothing. PHP's mysqlnd checks the certificate and the host name it
names together, so `verifyIdentity: false` alone is refused. Only `false` turns either check off.

## Constructors

### constructor

```php
public function __construct(?string $ca = null, ?string $cert = null, ?string $key = null, $rejectUnauthorized = true, $verifyIdentity = true)
```

Defined in: [MysqlSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlSsl.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ca?` | `?string` | **Default** `null` |
| `cert?` | `?string` | **Default** `null` |
| `key?` | `?string` | **Default** `null` |
| `rejectUnauthorized?` | `mixed` | **Default** `true` |
| `verifyIdentity?` | `mixed` | **Default** `true` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="rejectunauthorized"></a> `rejectUnauthorized` (readonly) | `bool` |  | [MysqlSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlSsl.php) |
| <a id="verifyidentity"></a> `verifyIdentity` (readonly) | `bool` |  | [MysqlSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlSsl.php) |
| <a id="ca"></a> `ca` (readonly) | `?string` |  | [MysqlSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlSsl.php) |
| <a id="cert"></a> `cert` (readonly) | `?string` |  | [MysqlSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlSsl.php) |
| <a id="key"></a> `key` (readonly) | `?string` |  | [MysqlSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/MysqlSsl.php) |

