<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * A SQL statement issued outside a request scope in a SAPI that opens none, such as `cli`: its connections and the mark
 * that it used a writer would be left to the next unit of work. Open the scope with one line around each unit of work:
 * `Middleware::run($fn)` (or
 * `Leaves::withTransport($ctx, $dialect, $fn)`). Carries a stable `kind`, like {@see WriteOutsideTransactionError}.
 */
// @implements REQ-1
final class SqlOutsideScopeError extends \RuntimeException
{
    public const KIND = 'sql_outside_scope';
    public readonly string $kind;

    // @implements REQ-1
    public function __construct()
    {
        $this->kind = self::KIND;
        parent::__construct(
            'SQL was issued outside a request scope. Open the scope with one line around each unit of work: '
            . 'Middleware::run(fn () => ...) in a cli command.'
        );
    }
}
