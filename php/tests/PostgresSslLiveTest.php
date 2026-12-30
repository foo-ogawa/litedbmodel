<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * `postgres.ssl` on the TLS-only PostgreSQL server of docker-compose.tls.yml. The server's certificate holds
 * localhost and 127.0.0.1, not 127.0.0.2.
 */
final class PostgresSslLiveTest extends TestCase
{
    private const SESSION = 'SELECT ssl, client_dn FROM pg_stat_ssl WHERE pid = pg_backend_pid()';
    private const OVER_TLS = ['ssl' => true, 'client_dn' => null];
    private const VARIABLES = ['PGSSLMODE', 'PGSSLROOTCERT', 'SSL_CERT_FILE', 'HOME'];

    /** @var array<string, string|false> */
    private array $environment = [];

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
        foreach (self::VARIABLES as $name) {
            $this->environment[$name] = getenv($name);
        }
        putenv('PGSSLMODE');
        putenv('PGSSLROOTCERT');
    }

    protected function tearDown(): void
    {
        DBModel::closeAllPools();
        foreach ($this->environment as $name => $value) {
            putenv($value === false ? $name : "$name=$value");
        }
    }

    private static function file(string $name): string
    {
        return (getenv('TEST_TLS_DIR') ?: '/tmp/litedbmodel-tls') . '/' . $name;
    }

    /**
     * @param ?array<string, mixed> $ssl `ca`, `cert` and `key` name files of the test certificates
     * @return array<string, mixed>
     */
    private static function config(string $host, ?array $ssl = null, ?int $port = null, string $database = 'postgres'): array
    {
        $config = [
            'driver' => 'postgres', 'host' => $host, 'port' => $port ?? (int) (getenv('TEST_TLS_PG_PORT') ?: '5434'),
            'database' => $database, 'user' => 'testuser', 'password' => 'testpass',
        ];
        if ($ssl !== null) {
            foreach (['ca', 'cert'] as $field) {
                if (isset($ssl[$field])) {
                    $ssl[$field] = self::file($ssl[$field]);
                }
            }
            $config['postgres'] = ['ssl' => $ssl];
        }
        return $config;
    }

    /** @return array<string, mixed> the TLS of a connection of `$config` */
    private static function session(array $config, array $options = []): array
    {
        DBModel::setConfig($config, $options);
        try {
            $rows = Middleware::run(static fn (): array => isset($options['writerConfig'])
                ? DBModel::withWriter(static fn (): array => Leaves::executeSQL(self::SESSION, []))
                : Leaves::executeSQL(self::SESSION, []));
            return (array) $rows[0];
        } finally {
            DBModel::closeAllPools();
        }
    }

    private static function failureOf(array $config, array $options = []): string
    {
        set_error_handler(static fn (): bool => true, E_WARNING);
        try {
            self::session($config, $options);
            return '';
        } catch (\PDOException $e) {
            return $e->getMessage();
        } finally {
            restore_error_handler();
        }
    }

    // @verifies CONF-5-01
    public function testPhpPostgresSslConnectsOverTlsOnly_postgres(): void
    {
        $this->assertEquals(self::OVER_TLS, self::session(self::config('localhost', ['ca' => 'ca.pem'])));
        $this->assertEquals(self::OVER_TLS, self::session(self::config('127.0.0.1', ['ca' => 'ca.pem'])));
        // libpq takes a key that only its owner reads.
        $key = tempnam(sys_get_temp_dir(), 'key');
        file_put_contents($key, (string) file_get_contents(self::file('client.key')));
        chmod($key, 0600);
        try {
            $session = self::session(self::config('127.0.0.1', ['ca' => 'ca.pem', 'cert' => 'client.pem', 'key' => $key]));
        } finally {
            unlink($key);
        }
        $this->assertSame('/CN=testclient', $session['client_dn']);
        // The database of the other tests, which has no TLS.
        $plain = (int) (getenv('TEST_DB_PORT') ?: '5433');
        $this->assertStringContainsString(
            'does not support SSL',
            self::failureOf(self::config('127.0.0.1', ['ca' => 'ca.pem'], $plain, 'testdb')),
        );
    }

    /** @return array<string, array{string, array<string, mixed>, string}> */
    public static function mismatches(): array
    {
        return [
            'another CA' => ['127.0.0.1', ['ca' => 'other-ca.pem'], 'certificate verify failed'],
            'the system\'s roots, without ca' => ['127.0.0.1', [], 'certificate verify failed'],
            'a name the certificate does not hold' => ['127.0.0.2', ['ca' => 'ca.pem'], 'does not match host name'],
            'only false turns the certificate check off: null' => [
                '127.0.0.1', ['ca' => 'other-ca.pem', 'rejectUnauthorized' => null], 'certificate verify failed',
            ],
            'only false turns the name check off: empty' => [
                '127.0.0.2', ['ca' => 'ca.pem', 'verifyIdentity' => ''], 'does not match host name',
            ],
            'another CA, the name not checked' => [
                '127.0.0.1', ['ca' => 'other-ca.pem', 'verifyIdentity' => false], 'certificate verify failed',
            ],
        ];
    }

    /** @param array<string, mixed> $ssl */
    // @verifies CONF-5-02
    #[DataProvider('mismatches')]
    public function testPhpPostgresSslChecksTheCertificateAndTheName_postgres(string $host, array $ssl, string $failure): void
    {
        $this->assertStringContainsString($failure, self::failureOf(self::config($host, $ssl)));
    }

    public function testPhpPostgresSslWithoutACaChecksAgainstTheRootsOfTheEnvironment_postgres(): void
    {
        putenv('SSL_CERT_FILE=' . self::file('ca.pem'));
        $this->assertEquals(self::OVER_TLS, self::session(self::config('127.0.0.1', [])));
        $this->assertStringContainsString('does not match host name', self::failureOf(self::config('127.0.0.2', [])));
    }

    /** @return array<string, array{bool}> */
    public static function rootFiles(): array
    {
        return ['PGSSLROOTCERT' => [false], '~/.postgresql/root.crt' => [true]];
    }

    #[DataProvider('rootFiles')]
    public function testPhpPostgresSslOnlyFalseTurnsACheckOff_postgres(bool $inHome): void
    {
        // libpq's own `require` checks the certificate when it finds a root file.
        $home = sys_get_temp_dir() . '/pg-home-' . bin2hex(random_bytes(6));
        mkdir("$home/.postgresql", 0700, true);
        copy(self::file('other-ca.pem'), "$home/.postgresql/root.crt");
        putenv($inHome ? "HOME=$home" : 'PGSSLROOTCERT=' . self::file('other-ca.pem'));
        putenv('PGSSLMODE=require');
        try {
            $this->assertStringContainsString('certificate verify failed', self::failureOf(self::config('127.0.0.2')));
            $this->assertEquals(self::OVER_TLS, self::session(self::config('127.0.0.2', ['rejectUnauthorized' => false])));
            $this->assertEquals(self::OVER_TLS, self::session(self::config('127.0.0.2', ['ca' => 'ca.pem', 'verifyIdentity' => false])));
        } finally {
            unlink("$home/.postgresql/root.crt");
            rmdir("$home/.postgresql");
            rmdir($home);
        }
    }

    // @verifies CONF-5-03
    public function testPhpPostgresSslComesBeforePgsslmode_postgres(): void
    {
        putenv('PGSSLMODE=disable');
        putenv('PGSSLROOTCERT=' . self::file('other-ca.pem'));
        $this->assertEquals(self::OVER_TLS, self::session(self::config('127.0.0.1', ['ca' => 'ca.pem'])));
        $this->assertStringContainsString('pg_hba.conf', self::failureOf(self::config('127.0.0.1')));
        putenv('PGSSLMODE=verify-full');
        $this->assertStringContainsString('certificate verify failed', self::failureOf(self::config('127.0.0.1')));
        putenv('PGSSLROOTCERT=' . self::file('ca.pem'));
        $this->assertEquals(self::OVER_TLS, self::session(self::config('127.0.0.1')));
    }

    public function testPhpPostgresSslWriterConfigTakesIt_postgres(): void
    {
        putenv('PGSSLMODE=disable');
        $config = self::config('localhost', ['ca' => 'ca.pem']);
        $this->assertEquals(self::OVER_TLS, self::session($config, ['writerConfig' => ['host' => '127.0.0.1']]));
        $other = ['host' => '127.0.0.1', 'postgres' => ['ssl' => ['ca' => self::file('other-ca.pem')]]];
        $this->assertStringContainsString('certificate verify failed', self::failureOf($config, ['writerConfig' => $other]));
    }
}
