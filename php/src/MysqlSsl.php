<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The TLS of a MySQL connection (the TS `mysql2.ssl`). `ca` / `cert` / `key` are PEM file paths: `ca` signs
 * the server's certificate (null ⇒ the system's roots), `cert` and `key` are the client's.
 *
 * `rejectUnauthorized: false` checks nothing. PHP's mysqlnd checks the certificate and the host name it
 * names together, so `verifyIdentity: false` alone is refused. Only `false` turns either check off.
 */
// @implements CONF-2, CONF-2-1
final class MysqlSsl
{
    public readonly bool $rejectUnauthorized;
    public readonly bool $verifyIdentity;

    // @implements CONF-2, CONF-2-1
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
        if ($key !== null && $cert === null) {
            throw new \InvalidArgumentException('scp mysql: mysqlnd sends a client `key` only with its `cert`');
        }
        if ($this->rejectUnauthorized && !$this->verifyIdentity) {
            throw new \InvalidArgumentException(
                'scp mysql: PHP cannot check the certificate without its host name; '
                . '`verifyIdentity: false` needs `rejectUnauthorized: false`',
            );
        }
    }
}
