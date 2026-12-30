[API](../README.md) / PostgresSsl

# Class: PostgresSsl

Defined in: [PostgresSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresSsl.php)

The TLS of a PostgreSQL connection, with the fields of {@see MysqlSsl}. `ca` / `cert` / `key` are PEM file
paths: `ca` signs the server's certificate (null ⇒ `sslrootcert=system`, libpq 16 or later), `cert` and `key`
are the client's (null ⇒ as libpq takes them).

`rejectUnauthorized: false` checks nothing. `verifyIdentity: false` leaves the host name unchecked, which libpq
does only with a `ca`. Only `false` turns either check off.

## Constructors

### constructor

```php
public function __construct(?string $ca = null, ?string $cert = null, ?string $key = null, $rejectUnauthorized = true, $verifyIdentity = true)
```

Defined in: [PostgresSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresSsl.php)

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
| <a id="rejectunauthorized"></a> `rejectUnauthorized` (readonly) | `bool` |  | [PostgresSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresSsl.php) |
| <a id="verifyidentity"></a> `verifyIdentity` (readonly) | `bool` |  | [PostgresSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresSsl.php) |
| <a id="ca"></a> `ca` (readonly) | `?string` |  | [PostgresSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresSsl.php) |
| <a id="cert"></a> `cert` (readonly) | `?string` |  | [PostgresSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresSsl.php) |
| <a id="key"></a> `key` (readonly) | `?string` |  | [PostgresSsl.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/PostgresSsl.php) |

