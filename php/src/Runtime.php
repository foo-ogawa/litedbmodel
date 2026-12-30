<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — PHP runtime version SSoT (WS7d, #33).
 *
 * The execution path is the bc-generated `php-native` module calling the leaf transport ({@see Leaves::withTransport()} →
 * `query`/`writeSQL`/`writeReturning` → the central execute/run seam in {@see ExecutionContext}).
 * This class carries only the in-source version mirror that `scripts/sync-versions.mjs` keeps in
 * lockstep with `package.json` (the Packagist git-tag mirror).
 *
 * @internal
 */
// @implements PUB-2
final class Runtime
{
    /** Version mirrored from package.json by scripts/sync-versions.mjs (SSoT). */
    public const VERSION = '2.4.1';
}
