<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The PostgreSQL-only connection settings (the TS `DBConfig.postgres`). `ssl` connects over TLS only, whatever
 * `PGSSLMODE` says; without it libpq reads `PGSSLMODE` and its other environment variables.
 */
// @implements CONF-5
final class PostgresOptions
{
    // @implements CONF-5
    public function __construct(public readonly ?PostgresSsl $ssl = null)
    {
    }

    /**
     * These settings as parameters of a `pgsql:` DSN, which libpq takes before its environment variables.
     *
     * @internal
     */
    // @implements CONF-5
    public function dsnParameters(): string
    {
        $ssl = $this->ssl;
        if ($ssl === null) {
            return '';
        }
        $parameters = [
            // libpq prefers GSSAPI encryption to TLS, whatever `sslmode` says, unless it is turned off.
            'gssencmode' => 'disable',
            'sslmode' => match (true) {
                !$ssl->rejectUnauthorized => 'require',
                !$ssl->verifyIdentity => 'verify-ca',
                default => 'verify-full',
            },
            // libpq's `require` checks the certificate when the root file is there (`PGSSLROOTCERT`,
            // ~/.postgresql/root.crt), and an empty value falls back to those: a path that no file can have.
            'sslrootcert' => $ssl->rejectUnauthorized ? $ssl->ca ?? 'system' : '/dev/null/no-root-certificate',
            'sslcert' => $ssl->cert,
            'sslkey' => $ssl->key,
        ];
        $dsn = '';
        foreach ($parameters as $name => $value) {
            if ($value !== null) {
                $dsn .= ";$name='" . addcslashes($value, "\\'") . "'";
            }
        }
        return $dsn;
    }
}
