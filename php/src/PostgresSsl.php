<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The TLS of a PostgreSQL connection, with the fields of {@see MysqlSsl}. `ca` / `cert` / `key` are PEM file
 * paths: `ca` signs the server's certificate (null ⇒ `sslrootcert=system`, libpq 16 or later), `cert` and `key`
 * are the client's (null ⇒ as libpq takes them).
 *
 * `rejectUnauthorized: false` checks nothing. `verifyIdentity: false` leaves the host name unchecked, which libpq
 * does only with a `ca`. Only `false` turns either check off.
 */
// @implements CONF-5
final class PostgresSsl
{
    public readonly bool $rejectUnauthorized;
    public readonly bool $verifyIdentity;

    // @implements CONF-5
    public function __construct(
        public readonly ?string $ca = null,
        public readonly ?string $cert = null,
        public readonly ?string $key = null,
        // Untyped: a `bool` parameter would turn the empty string of a configuration into `false`.
        mixed $rejectUnauthorized = true,
        mixed $verifyIdentity = true,
    ) {
        $this->rejectUnauthorized = $rejectUnauthorized !== false;
        $this->verifyIdentity = $verifyIdentity !== false;
    }
}
