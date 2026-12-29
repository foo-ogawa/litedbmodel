[API](../README.md) / LiveDb

# Class: LiveDb

Defined in: [LiveDb.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LiveDb.php)

litedbmodel v2 SCP — LIVE PostgreSQL / MySQL PDO connections (WS7g, #36).

The PHP leg of the coordinated cross-language live-DB validation pass. The leaf transport
binding ({@see Leaves::withTransport()}) takes ANY `\PDO`; this file opens one for each of the two
servers:

  - Postgres ({@see PgLivePdo}): the `postgres`-tagged bundle renders `$N` placeholders (the
    Render final-pass), but PDO_pgsql binds `?` positionally (it does NOT translate `$N`). This
    subclass rewrites `$N`→`?` in `prepare()`/`exec()` before handing SQL to the real driver.
    RETURNING is native on PG, so a RETURNING row comes back through the normal fetch.

  - MySQL: the `mysql`-tagged bundle renders `?` (native to PDO_mysql — no rewrite). MySQL 8.0 has NO
    `RETURNING`: a write that returns the primary keys of its rows carries what gives them
    ({@see MysqlReturning}). A statement of the application is sent as it is written, except a
    `DELETE … RETURNING`, whose rows are read before it ({@see MysqlReturning::deleted()}).

Both run with PDO autocommit ON so the runtime's explicit `BEGIN`/`COMMIT`/`ROLLBACK` envelope
(issued by the tx combinator through the seam) drives a REAL transaction on the live DB.

## Methods

### postgres()

```php
public static function postgres(string $host, int $port, string $user, string $password, string $dbname): PDO
```

Defined in: [LiveDb.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LiveDb.php)

Connect to a live Postgres, returning a placeholder-adapting `\PDO`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `host` | `string` |
| `port` | `int` |
| `user` | `string` |
| `password` | `string` |
| `dbname` | `string` |

#### Returns

`PDO`

***

### mysql()

```php
public static function mysql(string $host, int $port, string $user, string $password, string $dbname): PDO
```

Defined in: [LiveDb.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LiveDb.php)

Connect to a live MySQL.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `host` | `string` |
| `port` | `int` |
| `user` | `string` |
| `password` | `string` |
| `dbname` | `string` |

#### Returns

`PDO`

***

### mysqlFoundRows()

```php
public static function mysqlFoundRows(): int
```

Defined in: [LiveDb.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LiveDb.php)

The attribute that makes a MySQL connection count the rows an UPDATE matched (CLIENT_FOUND_ROWS), as the other
languages' do, so an UPDATE that writes a row's own values reports it. PHP 8.4+ names it Pdo\Mysql::ATTR_FOUND_ROWS;
8.1–8.3 have only PDO::MYSQL_ATTR_FOUND_ROWS.

#### Returns

`int`

