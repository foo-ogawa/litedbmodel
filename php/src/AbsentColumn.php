<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The value at the position of a column its row does not have: a middleware answered the row, and left the
 * column out. {@see Field} reports it as a missing field.
 *
 * @internal
 */
enum AbsentColumn
{
    case Value;
}
