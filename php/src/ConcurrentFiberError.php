<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * A Fiber stopped (`Fiber::suspend()`) in a transaction, a `withWriter` or a request scope (`Middleware::run`,
 * `Leaves::withTransport`), and a statement or another of these came from elsewhere before it went on: that would run in what
 * the Fiber has open, and be saved or undone with it. Or the Fiber went on after what it was in had ended. Nothing is sent to
 * the database. A process serves one request at a time. Carries a stable `kind`, like {@see WriteOutsideTransactionError}.
 */
// @implements TX-10, REQ-2
final class ConcurrentFiberError extends \RuntimeException
{
    public const KIND = 'concurrent_fiber';
    public readonly string $kind;

    /** `$open` is what the Fiber has open; `$ended`: what that was opened in has ended. */
    // @implements TX-10, REQ-2
    public function __construct(string $open, bool $ended = false)
    {
        $this->kind = self::KIND;
        parent::__construct(($ended
            ? "This Fiber stopped in {$open}, and what that was opened in ended meanwhile. "
            : "A Fiber that is stopped has {$open} open, which this would run in. Let it end first. ")
            . 'A process serves one request at a time: requests cannot run in Fibers side by side.');
    }
}
