<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\RunInfo;
use LiteDbModel\Runtime\StatementIntent;

use function LiteDbModel\Runtime\checkWrite;
use function LiteDbModel\Runtime\run;

/**
 * One write as a write leaf issues it (`checkWrite`, then `run`) — for a test that writes SQL of its own.
 *
 * @param list<mixed> $params
 */
function runGuarded(ExecutionContext $ctx, string $sql, array $params, string $operation, ?string $model = null): RunInfo
{
    checkWrite($ctx, $operation, $model);
    return run($ctx, $sql, $params, StatementIntent::write());
}
