<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * A key of two values.
 *
 * @internal
 */
// @implements REL-1
final class Pair
{
    public function __construct(public mixed $a, public mixed $b)
    {
    }
}
