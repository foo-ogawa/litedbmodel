<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\LiveDb;

/** A database of the test's own, `self::DATABASE`, with a table `t (v)`, as the configuration of {@see DBModel}. */
trait OwnDatabase
{
    private string $kind;
    /** The application's own connection. */
    private \PDO $outside;
    private ?string $file = null;

    /** @return array<string, array{string}> */
    public static function servers(): array
    {
        return ['postgres' => ['postgres'], 'mysql' => ['mysql']];
    }

    protected function tearDown(): void
    {
        if ($this->file !== null) {
            unlink($this->file);
        }
    }

    /** @param array<string, mixed> $more */
    private function open(string $kind, array $more = []): void
    {
        $this->kind = $kind;
        if ($kind === 'sqlite') {
            $this->file = (string) tempnam(sys_get_temp_dir(), 'lm-');
        } else {
            $admin = $this->connect($kind === 'postgres' ? (getenv('TEST_DB_NAME') ?: 'testdb') : 'mysql');
            $admin->exec('DROP DATABASE IF EXISTS ' . self::DATABASE . ($kind === 'postgres' ? ' WITH (FORCE)' : ''));
            $admin->exec('CREATE DATABASE ' . self::DATABASE);
        }
        $this->outside = $this->connect();
        $this->outside->exec('CREATE TABLE t (v INTEGER)');
        DBModel::setConfig($more + $this->config(self::DATABASE));
    }

    /** @return array<string, mixed> */
    private function config(string $name): array
    {
        return match ($this->kind) {
            'sqlite' => ['driver' => 'sqlite', 'database' => $this->file],
            'postgres' => [
                'driver' => 'postgres', 'host' => getenv('TEST_DB_HOST') ?: '127.0.0.1', 'port' => (int) (getenv('TEST_DB_PORT') ?: '5433'),
                'user' => getenv('TEST_DB_USER') ?: 'testuser', 'password' => getenv('TEST_DB_PASSWORD') ?: 'testpass', 'database' => $name,
            ],
            default => [
                'driver' => 'mysql', 'host' => getenv('TEST_MYSQL_HOST') ?: '127.0.0.1', 'port' => (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
                'user' => getenv('TEST_MYSQL_ROOT_USER') ?: 'root', 'password' => getenv('TEST_MYSQL_ROOT_PASSWORD') ?: 'testpass', 'database' => $name,
            ],
        };
    }

    private function connect(string $name = self::DATABASE): \PDO
    {
        $c = $this->config($name);
        return match ($this->kind) {
            'sqlite' => new \PDO("sqlite:{$c['database']}"),
            'postgres' => LiveDb::postgres($c['host'], $c['port'], $c['user'], $c['password'], $name),
            default => LiveDb::mysql($c['host'], $c['port'], $c['user'], $c['password'], $name),
        };
    }

    /** @return list<int> the first column of the rows, as another connection sees them */
    private function see(string $sql): array
    {
        return array_map(intval(...), $this->outside->query($sql)->fetchAll(\PDO::FETCH_COLUMN));
    }
}
