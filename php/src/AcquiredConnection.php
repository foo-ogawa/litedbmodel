<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The writer connection of a database, taken by the application for transactions (the option `connection` of
 * {@see DBModel::transaction()}) so that connections are taken in the order of the calls. The request scope keeps it.
 */
// @implements TX-7, TX-7-2, FR-033
final class AcquiredConnection
{
    private bool $released = false;
    /** @var \WeakReference<\PDO> what was taken; the scope keeps it open, not this. */
    private readonly \WeakReference $pdo;

    /** @internal */
    public function __construct(private readonly RoutingConfig $routing, private readonly ?string $db)
    {
        $scope = ConnectionScope::current();
        $pair = $routing->registry->pairFor($db);
        $scope->markWriter($pair);
        $scope->connection($pair->writer);
        $this->pdo = \WeakReference::create($pair->writer->backingDriver()->pdo());
    }

    /**
     * End the use of the connection, once, however often it is called: it stays with the request scope. With a failure it is
     * dropped, and what follows in the scope runs on another one.
     */
    // @implements TX-7-2
    public function release(?\Throwable $error = null): void
    {
        if (!$this->released && $error !== null) {
            ConnectionScope::current()->discard($this->routing->registry->pairFor($this->db)->writer);
        }
        $this->released = true;
    }

    /**
     * Refuse a transaction on the database `$db` that this is no connection for.
     *
     * @internal
     */
    // @implements TX-7
    public function assertFor(?string $db): void
    {
        if ($this->released) {
            throw new \LogicException('transaction(): the connection given was released');
        }
        if (effectiveConnection($db) !== effectiveConnection($this->db)) {
            throw new \LogicException('transaction(): the connection given is one of another database');
        }
    }

    /**
     * Refuse a transaction on `$driver` when it has another connection by now: the one taken broke.
     *
     * @internal
     */
    // @implements TX-7
    public function assertOn(PdoDriver $driver): void
    {
        if ($driver->pdo() !== $this->pdo->get()) {
            throw new \RuntimeException('transaction(): the connection given broke');
        }
    }
}
