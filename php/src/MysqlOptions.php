<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The MySQL-only connection security settings (the TS `DBConfig.mysql2`). `ssl` connects over TLS, and a
 * server without TLS fails the connection. `serverPublicKey` is the path of the server's trusted RSA public
 * key (PEM), which encrypts the password of a connection without TLS. `allowPublicKeyRetrieval` lets the
 * driver ask the server for that key: mysqlnd does so whenever it needs the key and cannot be told not to,
 * so null and true are that, and false is refused unless `ssl` or `serverPublicKey` keeps it from asking.
 */
// @implements CONF-2, CONF-2-1
final class MysqlOptions
{
    // @implements CONF-2, CONF-2-1
    public function __construct(
        public readonly ?MysqlSsl $ssl = null,
        public readonly ?string $serverPublicKey = null,
        public readonly ?bool $allowPublicKeyRetrieval = null,
    ) {
        if ($serverPublicKey === '') {
            throw new \InvalidArgumentException('scp mysql: `serverPublicKey` is empty');
        }
        if ($allowPublicKeyRetrieval === false && $ssl === null && $serverPublicKey === null) {
            throw new \InvalidArgumentException(
                'scp mysql: PHP asks the server for its public key by itself; '
                . '`allowPublicKeyRetrieval: false` needs `ssl` or `serverPublicKey`',
            );
        }
    }

    /**
     * These settings as `\PDO` construction attributes.
     *
     * @return array<int, string|bool>
     * @internal
     */
    // @implements CONF-2
    public function pdoAttributes(): array
    {
        $attributes = [];
        if ($this->serverPublicKey !== null) {
            $attributes[\PDO::MYSQL_ATTR_SERVER_PUBLIC_KEY] = $this->serverPublicKey;
        }
        if ($this->ssl === null) {
            return $attributes;
        }
        foreach ([
            \PDO::MYSQL_ATTR_SSL_CA => $this->ssl->ca,
            \PDO::MYSQL_ATTR_SSL_CERT => $this->ssl->cert,
            \PDO::MYSQL_ATTR_SSL_KEY => $this->ssl->key,
        ] as $attribute => $path) {
            if ($path !== null) {
                $attributes[$attribute] = $path;
            }
        }
        // mysqlnd connects over TLS only when a CA, a certificate, a key or a cipher list is set.
        if ($this->ssl->ca === null && $this->ssl->cert === null && $this->ssl->key === null) {
            $attributes[\PDO::MYSQL_ATTR_SSL_CIPHER] = 'DEFAULT';
        }
        $attributes[\PDO::MYSQL_ATTR_SSL_VERIFY_SERVER_CERT] = $this->ssl->rejectUnauthorized;
        return $attributes;
    }
}
