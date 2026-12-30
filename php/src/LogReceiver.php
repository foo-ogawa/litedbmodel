<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * What the `logger` of {@see DBModel::setConfig()} receives the library's log messages with. The methods have the
 * names and arguments of PSR-3, so a PSR-3 logger is passed as it is: any object with these four methods is
 * accepted (it does not have to implement this interface).
 */
// @implements CONF-3-1
interface LogReceiver
{
    /** @param array<string,mixed> $context */
    // @implements CONF-3-1
    public function debug(string|\Stringable $message, array $context = []): void;

    /** @param array<string,mixed> $context */
    // @implements CONF-3-1
    public function info(string|\Stringable $message, array $context = []): void;

    /** @param array<string,mixed> $context */
    // @implements CONF-3-1
    public function warning(string|\Stringable $message, array $context = []): void;

    /** @param array<string,mixed> $context */
    // @implements CONF-3-1
    public function error(string|\Stringable $message, array $context = []): void;
}
