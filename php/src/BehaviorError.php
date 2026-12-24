<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * A failure of a generated module: a stable `failureCode`, the message, and the `detail` of the value it is about (null
 * when it is about none). The failure of a statement has the one of the runtime as its previous exception.
 */
final class BehaviorError extends \RuntimeException
{
    /** @param array<string,mixed>|null $detail */
    public function __construct(
        public readonly string $failureCode,
        string $message,
        public readonly ?array $detail = null,
        ?\Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
