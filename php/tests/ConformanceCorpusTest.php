<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use PHPUnit\Framework\TestCase;

/**
 * Frozen-corpus conformance test (WS7d #33; leaf/emitter cutover #144) — the §10 language axis.
 *
 * The PHP leg runs the module bc GENERATED for it from the SAME declaration the TS leg runs. These tests need no
 * server: the supported version, the three databases carrying the SAME declared endpoints, and generated modules that
 * expose them. A drifted corpus fails here.
 *
 * The run of the vectors against the databases is that of `conformance/livedb-run.ts`, which starts
 * `php/conformance/livedb_runner.php`.
 */
final class ConformanceCorpusTest extends TestCase
{
    private const LIVE_DIALECTS = ['sqlite', 'postgres', 'mysql'];

    private static function corpus(): \stdClass
    {
        $path = dirname(__DIR__, 2) . '/conformance/vectors-livedb/livedb.json';
        return json_decode((string) file_get_contents($path), false, 512, JSON_THROW_ON_ERROR);
    }

    // @verifies GEN-2-01
    public function testCorpusIsTheSupportedVersion(): void
    {
        // The runner pins the same constant; a bump must land on both sides together.
        self::assertSame(5, self::corpus()->corpusVersion);
    }

    // @verifies CONF-1-01, GEN-2-01
    public function testCorpusCoversBothLiveDialectsWithTheSameCases(): void
    {
        $byDialect = [];
        foreach (self::corpus()->vectors as $v) {
            $byDialect[$v->dialect][$v->entry] = true;
        }
        foreach (self::LIVE_DIALECTS as $d) {
            self::assertNotEmpty($byDialect[$d] ?? [], "the corpus carries no {$d} vectors");
            ksort($byDialect[$d]);
        }
        // The SAME declared endpoints on every database — what makes the §10 comparison meaningful.
        self::assertSame(array_keys($byDialect['postgres']), array_keys($byDialect['mysql']));
        self::assertSame(array_keys($byDialect['postgres']), array_keys($byDialect['sqlite']));
    }

    // @verifies GEN-1-01, FR-022-02
    public function testEveryVectorNamesAnEndpointTheGeneratedModuleExposes(): void
    {
        $root = dirname(__DIR__, 2);
        foreach (self::LIVE_DIALECTS as $dialect) {
            $path = "{$root}/php/conformance/behaviors_{$dialect}.php";
            self::assertFileExists($path, 'run `npm run conformance:gen:livedb`');
            // The generated module and the corpus come from ONE declaration, so every vector's entry
            // must be a component of the module bc emitted — a stale artifact fails here, no DB.
            $module = require $path;
            foreach (self::corpus()->vectors as $v) {
                if ($v->dialect === $dialect) {
                    self::assertContains($v->entry, $module::COMPONENT_NAMES_NATIVE, $v->name);
                }
            }
        }
    }
}
