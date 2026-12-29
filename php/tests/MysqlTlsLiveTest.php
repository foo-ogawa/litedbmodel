<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConnectionConfig;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\MysqlOptions;
use LiteDbModel\Runtime\MysqlSsl;
use LiteDbModel\Runtime\PdoPoolFactory;
use LiteDbModel\Runtime\SqlFailure;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\resolveConnectionConfig;

/** TLS and public key settings of MySQL, on the TLS server of docker-compose.tls.yml. */
final class MysqlTlsLiveTest extends TestCase
{
    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
    }

    private static function file(string $name): string
    {
        return (getenv('TEST_TLS_DIR') ?: '/tmp/litedbmodel-tls') . '/' . $name;
    }

    private static function port(): int
    {
        return (int) (getenv('TEST_TLS_MYSQL_PORT') ?: '3308');
    }

    /** The message of the failure to connect, or null; a TLS failure also raises warnings, kept quiet here. */
    private static function failureOf(callable $connect): ?string
    {
        set_error_handler(static fn (): bool => true, E_WARNING);
        try {
            $connect();
            return null;
        } catch (\PDOException $e) {
            return $e->getMessage();
        } finally {
            restore_error_handler();
        }
    }

    private static function connect(string $host, string $user, MysqlOptions $options): ?string
    {
        $config = new ConnectionConfig(
            driver: 'mysql',
            host: $host,
            port: self::port(),
            database: 'testdb',
            user: $user,
            password: 'testpass',
            mysql: $options,
        );
        return self::failureOf(static fn () => (new PdoPoolFactory())->build(resolveConnectionConfig($config), 'reader')['pool']->backingDriver()->pdo());
    }

    /** @return array<string, array{string, ?array<string, mixed>, ?string}> */
    public static function certificates(): array
    {
        return [
            'mysql, the server\'s CA' => ['127.0.0.1', ['ca' => 'ca.pem'], null],
            'mysql, another CA' => ['127.0.0.1', ['ca' => 'other-ca.pem'], 'using SSL'],
            'mysql, the system\'s roots' => ['127.0.0.1', [], 'using SSL'],
            'mysql, a name the certificate does not hold' => ['127.0.0.2', ['ca' => 'ca.pem'], 'using SSL'],
            'mysql, nothing checked' => ['127.0.0.2', ['ca' => 'other-ca.pem', 'rejectUnauthorized' => false], null],
            'mysql, only false turns the certificate check off: null' => [
                '127.0.0.1', ['ca' => 'other-ca.pem', 'rejectUnauthorized' => null], 'using SSL',
            ],
            'mysql, only false turns the certificate check off: empty' => [
                '127.0.0.1', ['ca' => 'other-ca.pem', 'rejectUnauthorized' => ''], 'using SSL',
            ],
            'mysql, only false turns the name check off: empty' => [
                '127.0.0.2', ['ca' => 'ca.pem', 'verifyIdentity' => ''], 'using SSL',
            ],
            'mysql, no TLS, an account that requires it' => ['127.0.0.1', null, 'Access denied'],
        ];
    }

    /** @param ?array<string, mixed> $ssl */
    // @verifies CONF-2-01, CONF-2-02, CONF-2-1, FR-020-01
    // @verifies FR-020-02
    #[DataProvider('certificates')]
    public function testTlsChecksTheCertificate(string $host, ?array $ssl, ?string $failure): void
    {
        if (isset($ssl['ca'])) {
            $ssl['ca'] = self::file($ssl['ca']);
        }
        $error = self::connect($host, 'tlsuser', new MysqlOptions(ssl: $ssl === null ? null : new MysqlSsl(...$ssl)));
        if ($failure === null) {
            $this->assertNull($error);
        } else {
            $this->assertStringContainsString($failure, (string) $error);
        }
    }

    // @verifies CONF-2-1, CONF-8
    public function testTheNameCannotBeLeftUncheckedAlone(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        new MysqlSsl(verifyIdentity: false);
    }

    // @verifies CONF-2-01
    public function testTlsClientCertificate(): void
    {
        $ca = self::file('ca.pem');
        $ssl = new MysqlSsl(ca: $ca, cert: self::file('client.pem'), key: self::file('client.key'));
        $this->assertNull(self::connect('127.0.0.1', 'certuser', new MysqlOptions(ssl: $ssl)));
        $without = new MysqlOptions(ssl: new MysqlSsl(ca: $ca));
        $this->assertStringContainsString('Access denied', (string) self::connect('127.0.0.1', 'certuser', $without));

        // A connection that fails with a `ca`, `cert` or `key` that is not a file fails with one text, and nothing in
        // the chain of the failure holds any of the value.
        $lines = explode("\n", trim((string) file_get_contents(self::file('client.key'))));
        $body = array_slice($lines, 1, -1);
        $values = [implode("\n", $body), implode('', $body), implode("\n", $lines), implode('\n', $lines)];
        $files = ['ca' => $ca, 'cert' => self::file('client.pem'), 'key' => self::file('client.key')];
        foreach (['ca', 'cert', 'key'] as $field) {
            foreach ($values as $value) {
                $options = new MysqlOptions(ssl: new MysqlSsl(...[$field => $value] + $files));
                $config = new ConnectionConfig(driver: 'mysql', host: '127.0.0.1', port: self::port(),
                    database: 'testdb', user: 'certuser', password: 'testpass', mysql: $options);
                try {
                    (new PdoPoolFactory())->build(resolveConnectionConfig($config), 'reader');
                    $this->fail("connected with a `{$field}` that is not a file");
                } catch (\PDOException $e) {
                    foreach ($body as $line) {
                        $this->assertStringNotContainsString(substr($line, 0, 16), (string) $e);
                    }
                    $this->assertNull($e->getPrevious());
                    $this->assertSame(
                        'scp mysql: cannot connect: `ssl.ca`, `ssl.cert` and `ssl.key` take the path of a PEM file',
                        $e->getMessage(),
                    );
                }
            }
        }

        // Without the certificate check, a `ca` that is not a file does not stop the connection.
        $unchecked = new MysqlSsl(ca: '/no/such/ca.pem', rejectUnauthorized: false);
        $this->assertNull(self::connect('127.0.0.1', 'tlsuser', new MysqlOptions(ssl: $unchecked)));
    }

    // @verifies CONF-2, CONF-2-1
    public function testTheConfiguredServerPublicKeyEncryptsThePassword(): void
    {
        $admin = new \PDO('mysql:host=127.0.0.1;port=' . self::port(), 'pkuser', 'testpass', [
            \PDO::MYSQL_ATTR_SSL_CA => self::file('ca.pem'),
            \PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION,
        ]);
        $connect = static function (MysqlOptions $options) use ($admin): ?string {
            // The server then exchanges the password again instead of answering from its cache.
            $admin->exec('FLUSH PRIVILEGES');
            return self::connect('127.0.0.1', 'pkuser', $options);
        };
        $key = self::file('server-public.pem');
        $this->assertNull($connect(new MysqlOptions(serverPublicKey: $key)));
        $other = new MysqlOptions(serverPublicKey: self::file('other-public.pem'));
        $this->assertStringContainsString('Access denied', (string) $connect($other));
        $this->assertNull($connect(new MysqlOptions(serverPublicKey: $key, allowPublicKeyRetrieval: false)));
        $this->assertNull($connect(new MysqlOptions(allowPublicKeyRetrieval: true)));
    }

    // @verifies CONF-2-1
    public function testPublicKeyRetrievalCannotBeRefusedWithoutTlsOrAKey(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        new MysqlOptions(allowPublicKeyRetrieval: false);
    }

    // @verifies CONF-8
    public function testAnEmptyServerPublicKeyIsRefused(): void
    {
        $refused = 0;
        foreach ([null, false] as $retrieval) {
            try {
                new MysqlOptions(serverPublicKey: '', allowPublicKeyRetrieval: $retrieval);
            } catch (\InvalidArgumentException $e) {
                $this->assertStringContainsString('serverPublicKey', $e->getMessage());
                $refused++;
            }
        }
        $this->assertSame(2, $refused);
    }

    // @verifies CONF-8
    public function testAClientKeyWithoutItsCertificateIsRefused(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        new MysqlSsl(key: self::file('client.key'));
    }

    // @verifies CONF-2-01, CONF-1
    public function testSetConfigReadsTheMysqlFields(): void
    {
        $config = [
            'driver' => 'mysql', 'host' => '127.0.0.1', 'port' => self::port(), 'database' => 'testdb',
            'user' => 'tlsuser', 'password' => 'testpass',
        ];
        $trusted = $config + ['mysql' => ['ssl' => ['ca' => self::file('ca.pem')]]];
        // The setup opens nothing: the connection is made, and fails, at the first use.
        $use = static function (array $config): void {
            DBModel::setConfig($config);
            Middleware::run(static fn () => DBModel::query('SELECT 1'));
        };
        $this->assertNull(self::failureOf(static fn () => $use($trusted)));
        $other = $config + ['mysql' => ['ssl' => ['ca' => self::file('other-ca.pem')]]];
        $this->assertStringContainsString('using SSL', (string) self::failureOf(static fn () => $use($other)));
    }

    // @verifies CONF-8
    public function testAWriterTakesWhatWriterConfigLeavesOut(): void
    {
        // The host, the port, the user, the password and the TLS settings of the writer are those of the database's config.
        $config = [
            'driver' => 'mysql', 'host' => '127.0.0.1', 'port' => self::port(), 'database' => 'testdb',
            'user' => 'tlsuser', 'password' => 'testpass', 'mysql' => ['ssl' => ['ca' => self::file('ca.pem')]],
        ];
        $this->assertNull(self::failureOf(static fn () => DBModel::setConfig($config, ['writerConfig' => ['database' => 'testdb']])));
        $rows = DBModel::withWriter(static fn (): array => Leaves::executeSQL("SHOW SESSION STATUS LIKE 'Ssl_cipher'", []));
        $this->assertNotSame('', $rows[0]->Value);
    }

    /**
     * Each parameter of MysqlOptions and MysqlSsl: on a database that is not MySQL it fails before anything opens; on
     * MySQL the connection with it ends otherwise than the one without it, so it takes effect or fails.
     */
    // @verifies FR-020-03
    public function testNoTlsSettingIsIgnored_mysql(): void
    {
        $ca = self::file('ca.pem');
        $otherCa = self::file('other-ca.pem');
        $cert = self::file('client.pem');
        $key = self::file('client.key');
        $trusted = ['ssl' => ['ca' => $ca]];
        // parameter, user, host, the settings without it, how that ends, the settings with it, how that ends (null: connected)
        $cases = [
            ['ssl', 'tlsuser', '127.0.0.1', [], 'Access denied', $trusted, null],
            ['ca', 'tlsuser', '127.0.0.1', ['ssl' => []], 'using SSL', $trusted, null],
            ['cert', 'tlsuser', '127.0.0.1', $trusted, null, ['ssl' => ['ca' => $ca, 'cert' => $cert]], 'using SSL'],
            ['cert', 'certuser', '127.0.0.1', $trusted, 'Access denied', ['ssl' => ['ca' => $ca, 'cert' => $cert, 'key' => $key]], null],
            ['key', 'tlsuser', '127.0.0.1', $trusted, null, ['ssl' => ['ca' => $ca, 'key' => $key]], '`key` only with its `cert`'],
            ['rejectUnauthorized', 'tlsuser', '127.0.0.1', ['ssl' => ['ca' => $otherCa]], 'using SSL',
                ['ssl' => ['ca' => $otherCa, 'rejectUnauthorized' => false]], null],
            ['verifyIdentity', 'tlsuser', '127.0.0.2', $trusted, 'using SSL',
                ['ssl' => ['ca' => $ca, 'verifyIdentity' => false]], '`verifyIdentity: false` needs'],
            ['serverPublicKey', 'pkuser', '127.0.0.1', [], null,
                ['serverPublicKey' => self::file('other-public.pem')], 'Access denied'],
            ['allowPublicKeyRetrieval', 'pkuser', '127.0.0.1', [], null,
                ['allowPublicKeyRetrieval' => false], '`allowPublicKeyRetrieval: false` needs'],
        ];

        $parameters = [];
        foreach ([MysqlOptions::class, MysqlSsl::class] as $class) {
            foreach ((new \ReflectionMethod($class, '__construct'))->getParameters() as $parameter) {
                $parameters[] = $parameter->getName();
            }
        }
        $covered = array_values(array_unique(array_column($cases, 0)));
        sort($parameters);
        sort($covered);
        $this->assertSame($parameters, $covered);

        $admin = new \PDO('mysql:host=127.0.0.1;port=' . self::port(), 'pkuser', 'testpass', [
            \PDO::MYSQL_ATTR_SSL_CA => $ca,
            \PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION,
        ]);
        foreach ($cases as [$name, $user, $host, $without, $endsWithout, $settings, $endsWith]) {
            $this->assertArrayNotHasKey($name, $without + ($without['ssl'] ?? []), $name);
            $this->assertArrayHasKey($name, $settings + ($settings['ssl'] ?? []), $name);
            foreach (['postgres', 'sqlite'] as $driver) {
                $other = ['driver' => $driver, 'host' => '127.0.0.1', 'port' => 1, 'database' => '/nonexistent/db'];
                foreach ([[$other + ['mysql' => $settings], []], [$other, ['writerConfig' => ['mysql' => $settings]]]] as [$config, $options]) {
                    try {
                        DBModel::setConfig($config, $options);
                        $this->fail("$name on $driver: no failure");
                    } catch (SqlFailure $e) {
                        $this->assertStringContainsString("apply to MySQL only (driver $driver)", $e->getMessage(), $name);
                    }
                }
                try {
                    new ConnectionConfig(driver: $driver, mysql: new MysqlOptions());
                    $this->fail("ConnectionConfig on $driver: no failure");
                } catch (SqlFailure $e) {
                    $this->assertStringContainsString("apply to MySQL only (driver $driver)", $e->getMessage(), $name);
                }
            }
            foreach ([[$without, $endsWithout], [$settings, $endsWith]] as [$mysql, $failure]) {
                // The server then exchanges the password again instead of answering from its cache.
                $admin->exec('FLUSH PRIVILEGES');
                $config = [
                    'driver' => 'mysql', 'host' => $host, 'port' => self::port(), 'database' => 'testdb',
                    'user' => $user, 'password' => 'testpass', 'mysql' => $mysql,
                ];
                set_error_handler(static fn (): bool => true, E_WARNING); // a TLS failure also raises warnings
                try {
                    DBModel::setConfig($config);
                    Middleware::run(static fn () => DBModel::query('SELECT 1'));
                    $error = null;
                } catch (\PDOException | SqlFailure | \InvalidArgumentException $e) {
                    $error = $e->getMessage();
                } finally {
                    restore_error_handler();
                }
                if ($failure === null) {
                    $this->assertNull($error, $name);
                } else {
                    $this->assertStringContainsString($failure, (string) $error, $name);
                }
            }
        }
    }
}
