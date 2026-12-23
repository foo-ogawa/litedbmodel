<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/** A statement answered another number of rows than it is declared to ({@see Rt::queryOptional()} / {@see Rt::queryOne()}). */
// @implements FR-404
final class RowCountError extends \RuntimeException
{
}
