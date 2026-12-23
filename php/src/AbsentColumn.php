<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The value at the position of a column its row does not have: a middleware answered the row, and left the
 * column out. {@see Field} reads it as NULL where the column may be NULL, and reports a missing field otherwise.
 *
 * @internal
 */
enum AbsentColumn
{
    case Value;
}
