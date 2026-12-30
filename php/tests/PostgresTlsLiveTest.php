<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ConnectionConfig;
use LiteDbModel\Runtime\LiveDb;
use LiteDbModel\Runtime\PdoPoolFactory;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\resolveConnectionConfig;

/** TLS to PostgreSQL, on the TLS-only server of docker-compose.tls.yml. */
final class PostgresTlsLiveTest extends TestCase
{
    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB test skipped');
        }
    }

    protected function tearDown(): void
    {
        putenv('PGSSLMODE');
        putenv('PGSSLROOTCERT');
    }

    /** @return array<string, array{?string, ?string, string, ?string}> */
    public static function modes(): array
    {
        return [
            'require, the server\'s CA' => ['require', 'ca.pem', '127.0.0.1', null],
            'require without a CA encrypts without checking' => ['require', null, '127.0.0.2', null],
            'require, another CA' => ['require', 'other-ca.pem', '127.0.0.1', 'certificate'],
            'disable, against a server that requires TLS' => ['disable', 'ca.pem', '127.0.0.1', 'pg_hba.conf'],
            'unset leaves the choice to libpq, which encrypts without checking' => [null, null, '127.0.0.2', null],
        ];
    }

    // @verifies CONF-5, CONF-5-1
    #[DataProvider('modes')]
    public function testTheConnectionFollowsPgsslmode(?string $mode, ?string $root, string $host, ?string $failure): void
    {
        $dir = getenv('TEST_TLS_DIR') ?: '/tmp/litedbmodel-tls';
        $port = (int) (getenv('TEST_TLS_PG_PORT') ?: '5434');
        putenv($mode === null ? 'PGSSLMODE' : "PGSSLMODE={$mode}");
        putenv($root === null ? 'PGSSLROOTCERT' : "PGSSLROOTCERT={$dir}/{$root}");
        $config = new ConnectionConfig(
            driver: 'postgres',
            host: $host,
            port: $port,
            database: 'postgres',
            user: 'testuser',
            password: 'testpass',
        );
        $connections = [
            static fn () => (new PdoPoolFactory())->build(resolveConnectionConfig($config), 'reader')['pool']->backingDriver()->pdo(),
            static fn () => LiveDb::postgres($host, $port, 'testuser', 'testpass', 'postgres'),
        ];
        foreach ($connections as $connect) {
            $error = null;
            try {
                $connect();
            } catch (\PDOException $e) {
                $error = $e->getMessage();
            }
            if ($failure === null) {
                $this->assertNull($error);
            } else {
                $this->assertStringContainsString($failure, (string) $error);
            }
        }
    }
}
