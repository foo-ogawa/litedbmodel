<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use BehaviorContractsNative\Conformance\TagLabel;
use BehaviorContractsNative\Conformance\TagRow;
use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;

use function LiteDbModel\Runtime\transaction;

/**
 * What the large-volume tests of SQLite and of the database servers share: reads of no row to 50,000, lists of 20,000 values, and
 * writes of 20,000 rows, with the generated entries (`test/fixtures/large-volume.sql`).
 */
trait LargeVolumeTrait
{
    private static function checkLargeVolume(string $dialect, \PDO $db): void
    {
        // The rows and their objects take about 120 MB, next to the 128 MB PHP starts with.
        $limit = (string) ini_set('memory_limit', '1G');
        $schema = array_values(array_filter(
            explode("\n", (string) file_get_contents(dirname(__DIR__, 2) . '/test/fixtures/large-volume.sql')),
            static fn (string $line): bool => $line !== '' && !str_starts_with($line, '--'),
        ));
        $entries = require __DIR__ . "/../conformance/behaviors_{$dialect}.php";
        $ctx = Context::of($db);
        $on = static fn (callable $fn): mixed => Leaves::withTransport($ctx, $dialect, $fn);
        $ids = static fn (array $rows): array => array_map(static fn (object $r): int => $r->id, $rows);
        $upFrom = static fn (int $from, int $n): array => $n === 0 ? [] : range($from, $from + $n - 1);
        try {
            foreach ($schema as $statement) {
                $db->exec($statement);
            }

            $first = [20_001 => [0, 0], 5 => [53_001, 1], 2 => [50_001, 999], 3 => [51_000, 1_000], 4 => [52_000, 1_001], 1 => [1, 50_000]];
            foreach ($first as $author => [$from, $n]) {
                self::assertSame($upFrom($from, $n), $ids($on(static fn (): array => $entries::posts($author))), "the posts of {$author}");
            }

            $named = $upFrom(40_001, 20_000);
            self::assertSame($named, $ids($on(static fn (): array => $entries::postsByIds($named))));

            // On MySQL without the tags of the posts: a prepared statement takes 65,535 keys at most.
            $users = $on(static fn (): array => $dialect === 'mysql' ? $entries::usersWithPostsByIds($upFrom(1, 20_000)) : $entries::usersWithPosts());
            self::assertSame($upFrom(1, 20_000), $ids($users));
            $wrong = array_filter($users, static function (object $user) use ($first, $upFrom, $ids): bool {
                [$from, $n] = $first[$user->id] ?? [52_996 + $user->id, 1];
                return $ids($user->posts()) !== $upFrom($from, $n);
            });
            self::assertSame([], $ids($wrong), 'each user has the posts of its own');
            unset($users, $wrong);

            $keys = $on(static fn (): mixed => transaction($ctx, static function () use ($entries, $upFrom): object {
                $entries::createTags(array_map(static fn (int $id): TagRow => new TagRow(id: $id, post_id: $id, label: "tag {$id}"), $upFrom(1, 20_000)));
                return $entries::relabelTagsReturning(array_map(static fn (int $id): TagLabel => new TagLabel(id: $id, label: "new {$id}"), $upFrom(1, 20_000)));
            }, null, $dialect));
            $written = array_merge(...$keys->values);
            sort($written);
            self::assertSame($upFrom(1, 20_000), $written);
            self::assertSame(20_000, (int) $db->query("SELECT COUNT(*) FROM conf_tags WHERE label LIKE 'new %'")->fetchColumn());
        } finally {
            foreach (array_slice($schema, 0, 4) as $statement) {
                $db->exec($statement);
            }
            ini_set('memory_limit', $limit);
        }
    }
}
