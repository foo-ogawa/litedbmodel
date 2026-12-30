<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The entry points of one named database, returned by {@see DBModel::createDBBase()}: the same
 * {@see DBModel::transaction()}, {@see DBModel::execute()}, {@see DBModel::query()} and {@see DBModel::withWriter()}, on
 * this database. The name is the `connection` option it was created with; a statement
 * of a generated function names the same database.
 */
// @implements MDB-1, GEN-6
final class DBBase
{
    // @implements MDB-1, GEN-6
    public function __construct(private readonly string $connection)
    {
    }

    /** The name this database is registered under. */
    // @implements MDB-1, GEN-6
    public function connection(): string
    {
        return $this->connection;
    }

    /**
     * Run `$fn` in one transaction on this database ({@see DBModel::transaction()}).
     *
     * @param callable():mixed $fn
     * @param array<string,mixed> $options
     */
    // @implements MDB-1, GEN-6
    public function transaction(callable $fn, array $options = []): mixed
    {
        return DBModel::transaction($fn, $options, $this->connection);
    }

    /** Is this code in a transaction of this database ({@see DBModel::inTransaction()})? */
    // @implements MDB-1, TX-10
    public function inTransaction(): bool
    {
        return DBModel::inTransaction($this->connection);
    }

    /** Take the writer connection of this database ({@see DBModel::acquireConnection()}). */
    // @implements TX-7-2, MDB-1
    public function acquireConnection(): AcquiredConnection
    {
        return DBModel::acquireConnection($this->connection);
    }

    /** The `\PDO` the reads of this database run on ({@see DBModel::getPdo()}). */
    // @implements CONF-14, MDB-1
    public function getPdo(): \PDO
    {
        return DBModel::getPdo($this->connection);
    }

    /**
     * Run a statement written by hand on this database ({@see DBModel::execute()}).
     *
     * @param list<mixed> $params
     */
    // @implements MDB-1, RAW-2
    public function execute(string $sql, array $params = []): RawResult
    {
        return DBModel::execute($sql, $params, $this->connection);
    }

    /**
     * The rows of {@see execute()}, run inside the `query` hooks.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements MDB-1, RAW-1
    public function query(string $sql, array $params = []): array
    {
        return DBModel::query($sql, $params, $this->connection);
    }

    /**
     * Run `$fn` with the reads of this database on its writer ({@see DBModel::withWriter()}).
     *
     * @param callable():mixed $fn
     */
    // @implements MDB-1, GEN-6
    public function withWriter(callable $fn): mixed
    {
        return withWriter($fn, Leaves::bound()[0], $this->connection);
    }
}
