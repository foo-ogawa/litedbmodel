/**
 * litedbmodel v2 SCP — the conformance harness (WS7a, #30; emitter cutover #154).
 *
 * The SINGLE source of the conformance vector corpus and the TS reference runner. Every vector is
 * captured from, and replayed through, the ONE settled pipeline (CLAUDE.md §1):
 *
 * ```
 * models + @behavior methods (./declarations: what an application writes)
 *   → lowerBehaviors                           the library's lowering (src/scp/emit)
 *   → tsc --strict over the lowered source     bc's authoring requirement
 *   → bc generate --lang typescript-native    the real CLI; no litedbmodel code in the path
 *   → bindJson(leafHandlers(ctx))              the ONLY hand-wiring: calling the generated method
 *   → SQLite / live PostgreSQL / live MySQL
 * ```
 *
 * There is no second generator and no programmatic compile: the corpus is a contract on the
 * ARTIFACT the other language runtimes run, not on a TS-only build.
 *
 * ## What a vector is
 *
 *   - `exec`         — the endpoint executed end-to-end against a real database for its dialect.
 *                      ONE execution pins BOTH axes: the ORDERED `{sql, params}` the transport
 *                      handed the driver (the render golden — in the driver-bound form, with the
 *                      SKIP fragments already assembled, `?`→`$N` already rendered and the array
 *                      params already encoded), and the FULL materialized result (nested relation
 *                      children included) plus, for a write, the resulting DB state. A render
 *                      golden is therefore always a statement a real database answered.
 *   - `expect-error` — a read that goes over a row cap (`findHardLimit`, `hasManyHardLimit`, a relation's
 *                      `hardLimit`): the call throws {@link LimitExceededError} with the exact fields.
 *   - `dialect`      — the `orderByNulls` dialect primitive.
 *
 * ## Dialect invariance (§10) is enforced at CAPTURE
 *
 * A read case is generated for all three dialects from the SAME declaration + input, and
 * {@link generateCorpus} FAILS LOUDLY if the three results are not identical; a write case is
 * cross-checked on its result and its resulting DB state. So "同一宣言+入力 → 同一結果"
 * is not a claim in a comment, it is a generation-time invariant, re-assertable from the frozen
 * corpus (see `test/scp/conformance-vectors.test.ts`).
 *
 * ## Content, never counts (#150)
 *
 * A relation-bearing vector carries a `relationFields` contract, and {@link checkRelationContent}
 * asserts every nested child's EXACT field set plus that each declared field is actually populated
 * in at least one child. The #150 defect (relation children returned as empty structs) passed every
 * row-count check; it cannot pass this one.
 */

// @implements GEN-2
import 'reflect-metadata';
import Database from 'better-sqlite3';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool as PgPool, types as pgTypes } from 'pg';
import mysql from 'mysql2/promise';
import { request } from '../test/helpers/requests.js';
import { closeAllPools, DBModel, generateBehaviors, type DBConfig, type LowerSpec } from '../src/index';
import { generatedModule, type GeneratedModule } from '../test/helpers/generated-module';
import { configurePgDeboxTypeParsers, contextForConnection, leafHandlers, leafHandlersAsync, LimitExceededError, mysqlConnectionPool, mysqlDeboxPoolOptions, pgConnectionPool, PooledAsyncContext, transaction, type AsyncConnection, type AsyncConnectionPool, type SyncConnection } from '../src/scp/index';
import { connectionForDriver, executeAsync, executeSafe, runAsync } from '../src/scp/exec-context';
import { dialectFor, type DialectName } from '../src/scp/dialect';
import { getColumnMeta } from '../src/decorators';

// MySQL is given a Date in the time zone of the process: every language runs the corpus in this one.
// @implements GEN-2
process.env.TZ = 'UTC';

// @implements GEN-2
const HERE = dirname(fileURLToPath(import.meta.url));

// ── Corpus versioning (SSoT — bumped on any refreeze, PROTOCOL-style) ─────────

/**
 * The conformance corpus schema version. A consumer runner fail-closes on a mismatch. Bumped to 5
 * for the emitter cutover (#154): a vector names a DECLARED ENDPOINT and carries the statements /
 * results the GENERATED module produced; the recorder-era `readGraph` / read-`bundle` artifacts and
 * the separate `write-render` kind are gone (a write is an emitted endpoint like any other).
 */
// @implements GEN-2, GEN-15
export const CORPUS_VERSION = 5 as const;

// @implements GEN-2, CONF-1
const ALL_DIALECTS: readonly DialectName[] = ['sqlite', 'postgres', 'mysql'] as const;

// ── Canonical JSON value encoding (bigint-safe) ───────────────────────────────

/** A JSON-safe encoding of a runtime value (bigint → tagged decimal string). */
// @implements GEN-2
export type EncodedValue =
  | null
  | boolean
  | number
  | string
  | { $bigint: string }
  | EncodedValue[]
  | { [k: string]: EncodedValue };

/** Encode a runtime value (possibly containing bigint) to pure JSON. */
// @implements GEN-2
export function encodeValue(v: unknown): EncodedValue {
  if (typeof v === 'bigint') return { $bigint: v.toString() };
  if (v === null || typeof v !== 'object') return v as EncodedValue;
  if (Array.isArray(v)) return v.map(encodeValue);
  if (v instanceof Uint8Array) return Buffer.from(v).toString('base64'); // the text the other languages read them as (GEN-12-5)
  const out: Record<string, EncodedValue> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = encodeValue(val);
  return out;
}

/** Decode a canonical value back to a runtime value (bigint tag → bigint). */
// @implements GEN-2
function decodeValue(v: EncodedValue): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decodeValue);
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === '$bigint') return BigInt((v as { $bigint: string }).$bigint);
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) out[k] = decodeValue(val as EncodedValue);
  return out;
}

/** The class of `./declarations` whose methods the vectors call (the `bc generate --behavior` argument). */
// @implements GEN-1
const BEHAVIOR = 'Conformance';

/**
 * The schema + seed, IDENTICAL for all three dialects (portable DDL). One schema is itself part of
 * the evidence that a divergent result is the dialect SQL diverging, never the fixture.
 */
// @implements GEN-2, CONF-1
export const SCHEMA: readonly string[] = [
  'DROP VIEW IF EXISTS conf_post_counts',
  'DROP TABLE IF EXISTS conf_messages',
  'DROP TABLE IF EXISTS conf_bigs',
  'DROP TABLE IF EXISTS conf_settings',
  'DROP TABLE IF EXISTS conf_labels',
  'DROP TABLE IF EXISTS conf_lot_notes',
  'DROP TABLE IF EXISTS conf_lots',
  'DROP TABLE IF EXISTS conf_sums',
  'DROP TABLE IF EXISTS conf_rate_uses',
  'DROP TABLE IF EXISTS conf_rates',
  'DROP TABLE IF EXISTS conf_seals',
  'DROP TABLE IF EXISTS conf_places',
  'DROP TABLE IF EXISTS conf_owners',
  'DROP TABLE IF EXISTS conf_boxes',
  'DROP TABLE IF EXISTS conf_word_uses',
  'DROP TABLE IF EXISTS conf_words',
  'DROP TABLE IF EXISTS conf_items',
  'DROP TABLE IF EXISTS conf_members',
  'DROP TABLE IF EXISTS conf_profiles',
  'DROP TABLE IF EXISTS conf_names',
  'DROP TABLE IF EXISTS conf_entries_written',
  'DROP TABLE IF EXISTS conf_entries',
  'DROP TABLE IF EXISTS conf_phrases',
  'DROP TABLE IF EXISTS conf_parts',
  'DROP TABLE IF EXISTS conf_accounts',
  'DROP TABLE IF EXISTS conf_notes',
  'DROP TABLE IF EXISTS conf_bookings',
  'DROP TABLE IF EXISTS func',
  'DROP TABLE IF EXISTS trait',
  'DROP TABLE IF EXISTS conf_routes',
  'DROP TABLE IF EXISTS pass',
  'DROP TABLE IF EXISTS impl',
  'DROP TABLE IF EXISTS conf_shelves',
  'DROP TABLE IF EXISTS conf_mates',
  'DROP TABLE IF EXISTS conf_old_mates',
  'DROP TABLE IF EXISTS conf_switches',
  'DROP TABLE IF EXISTS conf_lamps',
  'DROP TABLE IF EXISTS conf_slots',
  'DROP TABLE IF EXISTS conf_stamps',
  'DROP TABLE IF EXISTS conf_cards',
  'DROP TABLE IF EXISTS conf_papers',
  'DROP TABLE IF EXISTS conf_lines',
  'DROP TABLE IF EXISTS conf_docs',
  'DROP TABLE IF EXISTS conf_typed',
  'DROP TABLE IF EXISTS conf_tags',
  'DROP TABLE IF EXISTS conf_posts',
  'DROP TABLE IF EXISTS conf_users',
  'CREATE TABLE conf_users (id INT PRIMARY KEY, name TEXT, post_count INT NOT NULL DEFAULT 0)',
  'CREATE TABLE conf_posts (id INT PRIMARY KEY, author_id INT NOT NULL, title TEXT NOT NULL, status TEXT, created_at TEXT NOT NULL)',
  'CREATE TABLE conf_tags (id INT PRIMARY KEY, post_id INT NOT NULL, label TEXT)',
  "INSERT INTO conf_users (id, name, post_count) VALUES (1, 'Ada', 2)",
  "INSERT INTO conf_users (id, name, post_count) VALUES (2, 'Bob', 1)",
  "INSERT INTO conf_users (id, name, post_count) VALUES (3, 'Cy', 0)",
  "INSERT INTO conf_posts (id, author_id, title, status, created_at) VALUES (10, 1, 'a1', 'live', '2026-02-01')",
  "INSERT INTO conf_posts (id, author_id, title, status, created_at) VALUES (11, 1, 'a2', 'draft', '2026-03-01')",
  "INSERT INTO conf_posts (id, author_id, title, status, created_at) VALUES (12, 2, 'b1', 'live', '2026-01-15')",
  "INSERT INTO conf_tags (id, post_id, label) VALUES (100, 10, 'greeting')",
  "INSERT INTO conf_tags (id, post_id, label) VALUES (101, 10, 'first')",
  "INSERT INTO conf_tags (id, post_id, label) VALUES (102, 12, 'world')",
  'CREATE VIEW conf_post_counts AS SELECT author_id, COUNT(*) AS posts FROM conf_posts GROUP BY author_id',
  // Each member has items of its own group and of the other: a read that left the group out gives all four.
  'CREATE TABLE conf_members (id INT PRIMARY KEY, group_id INT NOT NULL)',
  'INSERT INTO conf_members (id, group_id) VALUES (1, 1)',
  'INSERT INTO conf_members (id, group_id) VALUES (2, 2)',
  'CREATE TABLE conf_items (id INT PRIMARY KEY, member_id INT NOT NULL, group_id INT NOT NULL)',
  'INSERT INTO conf_items (id, member_id, group_id) VALUES (1, 1, 1)',
  'INSERT INTO conf_items (id, member_id, group_id) VALUES (2, 1, 2)',
  'INSERT INTO conf_items (id, member_id, group_id) VALUES (3, 2, 1)',
  'INSERT INTO conf_items (id, member_id, group_id) VALUES (4, 2, 2)',
  // Two for the first member, and the first of them has no text: the profile is that one, not the one with a text.
  'CREATE TABLE conf_profiles (id INT PRIMARY KEY, member_id INT NOT NULL, bio TEXT, mentor_id INT)',
  'INSERT INTO conf_profiles (id, member_id, bio, mentor_id) VALUES (1, 1, NULL, NULL)',
  "INSERT INTO conf_profiles (id, member_id, bio, mentor_id) VALUES (2, 1, 'second', NULL)",
  "INSERT INTO conf_profiles (id, member_id, bio, mentor_id) VALUES (3, 2, 'only', 1)",
  'CREATE TABLE conf_messages (id INT PRIMARY KEY, to_box VARCHAR(20) NOT NULL, from_box VARCHAR(20) NOT NULL, sent_at BIGINT NOT NULL, read_at BIGINT)',
  "INSERT INTO conf_messages (id, to_box, from_box, sent_at, read_at) VALUES (1, 'a', 'x', 1766800000000, NULL)",
  "INSERT INTO conf_messages (id, to_box, from_box, sent_at, read_at) VALUES (2, 'a', 'x', 1766800001000, 1766800005000)",
  "INSERT INTO conf_messages (id, to_box, from_box, sent_at, read_at) VALUES (3, 'a', 'y', 1766800002000, NULL)",
  "INSERT INTO conf_messages (id, to_box, from_box, sent_at, read_at) VALUES (4, 'b', 'x', 1766800003000, 1766800009000)",
  "INSERT INTO conf_messages (id, to_box, from_box, sent_at, read_at) VALUES (5, 'a', 'x', 1766800004000, 1766800006000)",
  // #137 — the read-decode row set. TIMESTAMP + SMALLINT are portable DDL on all three servers, and
  // `'YYYY-MM-DD HH:MM:SS'` is the literal form all three round-trip unchanged.
  'CREATE TABLE conf_typed (id INT PRIMARY KEY, ts TIMESTAMP NOT NULL, flag SMALLINT NOT NULL, label TEXT)',
  "INSERT INTO conf_typed (id, ts, flag, label) VALUES (1, '2026-01-01 00:00:00', 1, 'alpha')",
  "INSERT INTO conf_typed (id, ts, flag, label) VALUES (2, '2026-02-01 12:34:56', 0, 'beta')",
  "INSERT INTO conf_typed (id, ts, flag, label) VALUES (3, '2026-03-15 23:59:59', 1, 'gamma')",
  // The two RETURNING-create key shapes. `VARCHAR(36)` (not TEXT/UUID) is the portable spelling of a
  // string primary key: MySQL rejects a TEXT key without a length, PostgreSQL has no MySQL `CHAR(36)`
  // padding surprise on VARCHAR, and SQLite takes either.
  'CREATE TABLE conf_docs (doc_id VARCHAR(36) PRIMARY KEY, title TEXT NOT NULL)',
  "INSERT INTO conf_docs (doc_id, title) VALUES ('11111111-1111-1111-1111-111111111111', 'seeded doc')",
  // BOTH seeded lines share `order_id = 10`: that is what makes a recovery keyed on the first PK
  // column alone observable (it would answer with the seeded line too).
  'CREATE TABLE conf_lines (order_id INT NOT NULL, line_no INT NOT NULL, sku TEXT NOT NULL, PRIMARY KEY (order_id, line_no))',
  "INSERT INTO conf_lines (order_id, line_no, sku) VALUES (10, 1, 'SKU-1')",
  'CREATE TABLE conf_notes (id INT PRIMARY KEY, author_id INT NOT NULL, body TEXT NOT NULL, archived INT NOT NULL)',
  "INSERT INTO conf_notes (id, author_id, body, archived) VALUES (1, 1, 'n1', 0)",
  "INSERT INTO conf_notes (id, author_id, body, archived) VALUES (2, 1, 'n2 archived', 1)",
  "INSERT INTO conf_notes (id, author_id, body, archived) VALUES (3, 2, 'n3', 0)",
  "INSERT INTO conf_notes (id, author_id, body, archived) VALUES (4, 3, 'n4 archived', 1)",
  'CREATE TABLE conf_stamps (id INT PRIMARY KEY, at TIMESTAMP NULL)',
  "INSERT INTO conf_stamps (id, at) VALUES (1, '2026-06-01 03:00:00')",
  "INSERT INTO conf_stamps (id, at) VALUES (2, '2026-06-01 04:30:00')",
  "INSERT INTO conf_stamps (id, at) VALUES (3, '2026-06-02 00:00:00')",
  // Date-times that keep microseconds on all three: none of the values ends in 0, which PostgreSQL would not print.
  'CREATE TABLE conf_slots (id INT PRIMARY KEY, at TIMESTAMP(6) NOT NULL, room VARCHAR(8) NOT NULL)',
  "INSERT INTO conf_slots (id, at, room) VALUES (1, '2026-06-01 03:00:00.001001', 'a')",
  "INSERT INTO conf_slots (id, at, room) VALUES (2, '2026-06-01 03:00:00.001002', 'a')",
  "INSERT INTO conf_slots (id, at, room) VALUES (3, '2026-06-01 03:00:00.002001', 'a')",
  'CREATE TABLE func (id INT PRIMARY KEY, type VARCHAR(8), fn INT, self VARCHAR(8), class VARCHAR(8), def VARCHAR(8), lambda VARCHAR(8), echo VARCHAR(8), err VARCHAR(8), ctx VARCHAR(8))',
  "INSERT INTO func (id, type, fn, self, class, def, lambda, echo, err, ctx) VALUES (1, 't1', 11, 's1', 'c1', 'd1', 'l1', 'e1', 'r1', 'x1'), (2, 't2', 13, 's2', 'c2', NULL, 'l2', 'e2', 'r2', 'x2')",
  'CREATE TABLE impl (id INT PRIMARY KEY, fn INT, nil VARCHAR(8), super VARCHAR(8), this VARCHAR(8), params VARCHAR(8))',
  "INSERT INTO impl (id, fn, nil, super, this, params) VALUES (11, 1, 't1', 's1', 'h1', 'p1'), (12, 1, 't2', 's2', 'h2', 'p2'), (13, 2, 't2', 's3', 'h3', 'p3')",
  'CREATE TABLE trait (class VARCHAR(8) PRIMARY KEY, class_ VARCHAR(8), class__ VARCHAR(8), input VARCHAR(8), handlers VARCHAR(8), global VARCHAR(8), property VARCHAR(8))',
  `INSERT INTO trait (class, class_, class__, input, handlers, global, property) VALUES ('w1', 'a1', 'b1', 'i1', 'h1', 'g1', NULL), ('w2', 'a2', 'b2', 'i2', 'h2', 'g2', 'p2')`,
  'CREATE TABLE conf_routes (id INT PRIMARY KEY, doc JSON)',
  'CREATE TABLE pass (id INT PRIMARY KEY, class VARCHAR(8), this VARCHAR(8))',
  "INSERT INTO pass (id, class, this) VALUES (1, 'w1', 'a1'), (2, 'w1', 'a2'), (3, 'w2', 'a2')",
  'CREATE TABLE conf_shelves (id INT PRIMARY KEY, zone VARCHAR(8), body VARCHAR(8) NOT NULL, kind VARCHAR(8) NOT NULL, area VARCHAR(8), code VARCHAR(8) NOT NULL)',
  `INSERT INTO conf_shelves (id, zone, body, kind, area, code) VALUES (10, 'z1', 'b1', 'k1', NULL, 'c1'), (12, NULL, 'b2', 'k2', 'a2', 'c2')`,
  'CREATE TABLE conf_mates (id INT PRIMARY KEY, team INT NOT NULL)',
  'INSERT INTO conf_mates (id, team) VALUES (1, 1), (2, 1)',
  'CREATE TABLE conf_old_mates (id INT PRIMARY KEY, team INT NOT NULL)',
  'INSERT INTO conf_old_mates (id, team) VALUES (1, 1), (2, 2), (3, 1)',
  'CREATE TABLE conf_switches (id INT PRIMARY KEY, lit BOOLEAN, level DOUBLE PRECISION)',
  'INSERT INTO conf_switches (id, lit, level) VALUES (1, TRUE, 0.5), (2, FALSE, 90.28571428571429), (3, TRUE, 2.75), (4, NULL, 0.5)',
  // The levels of the lamps 16 and 17 are those next to that of 12: what it is when its last digit is lost.
  'CREATE TABLE conf_lamps (id INT PRIMARY KEY, lit BOOLEAN, level DOUBLE PRECISION)',
  'INSERT INTO conf_lamps (id, lit, level) VALUES (11, TRUE, 0.5), (12, FALSE, 90.28571428571429), (13, TRUE, 2.75), (14, FALSE, 0.5), (15, NULL, NULL), (16, FALSE, 90.28571428571428), (17, FALSE, 90.2857142857143), (18, TRUE, 0.5)',
  'CREATE TABLE conf_bookings (id INT PRIMARY KEY, at TIMESTAMP(6) NOT NULL, room VARCHAR(8) NOT NULL)',
  "INSERT INTO conf_bookings (id, at, room) VALUES (11, '2026-06-01 03:00:00.001001', 'a')",
  "INSERT INTO conf_bookings (id, at, room) VALUES (12, '2026-06-01 03:00:00.001002', 'a')",
  "INSERT INTO conf_bookings (id, at, room) VALUES (13, '2026-06-01 03:00:00.002001', 'a')",
  'CREATE TABLE conf_accounts (account_id INT PRIMARY KEY, mail_addr VARCHAR(191) NOT NULL UNIQUE, display_name TEXT, constructor TEXT)',
  "INSERT INTO conf_accounts (account_id, mail_addr, display_name) VALUES (1, 'ada@example.com', 'Ada')",
  "INSERT INTO conf_accounts (account_id, mail_addr, display_name, constructor) VALUES (2, 'bob@example.com', 'Bob', 'seed')",
  // Parts 1 and 2 hold for every condition of `matchingParts` and `partsByHelpers`. Of the first, each other row fails the one
  // condition its comment names (row 12 on: of the second, too), so a condition that is left out or wrong gives one row more.
  'CREATE TABLE conf_parts (id INT PRIMARY KEY, width INT NOT NULL, height INT NOT NULL, depth INT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, gone TEXT, seen TEXT, active BOOLEAN NOT NULL, archived BOOLEAN NOT NULL)',
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (1, 15, 10, 10, 'abc', 'x', NULL, 's', TRUE, FALSE)",
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (2, 15, 20, 20, 'abd', 'y', NULL, 's', TRUE, FALSE)",
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (3, 10, 10, 10, 'abc', 'x', NULL, 's', TRUE, TRUE)", // gt; dbFalse
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (4, 20, 10, 10, 'abc', 'x', NULL, 's', FALSE, FALSE)", // lt; dbTrue
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (5, 15, 9, 10, 'abc', 'x', NULL, 's', FALSE, FALSE)", // gte
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (6, 15, 21, 10, 'abc', 'x', NULL, 's', FALSE, FALSE)", // lte
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (7, 15, 15, 10, 'abc', 'x', NULL, 's', FALSE, FALSE)", // ne
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (8, 15, 10, 9, 'abc', 'x', NULL, 's', FALSE, FALSE)", // between
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (9, 15, 10, 21, 'abc', 'x', NULL, 's', FALSE, FALSE)", // between
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (10, 15, 10, 10, 'xbc', 'x', NULL, 's', FALSE, FALSE)", // like
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (11, 15, 10, 10, 'abz', 'x', NULL, 's', FALSE, FALSE)", // notLike
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (12, 15, 10, 10, 'abc', 'z', NULL, 's', TRUE, FALSE)", // in; dbIn
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (13, 15, 10, 10, 'abc', 'p', NULL, 's', FALSE, FALSE)", // notIn
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (14, 15, 10, 10, 'abc', 'x', 'g', 's', TRUE, FALSE)", // isNull; dbNull
  "INSERT INTO conf_parts (id, width, height, depth, name, kind, gone, seen, active, archived) VALUES (15, 15, 10, 10, 'abc', 'x', NULL, NULL, TRUE, FALSE)", // isNotNull; dbNotNull
  'CREATE TABLE conf_phrases (id INT PRIMARY KEY, body TEXT NOT NULL)',
  'CREATE TABLE conf_entries (id INT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL)',
  "INSERT INTO conf_entries (id, title, created_at) VALUES (1, 'A', '2026-01-01')",
  "INSERT INTO conf_entries (id, title, created_at) VALUES (2, 'B', '2026-02-01')",
  'CREATE TABLE conf_entries_written (id INT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL)',
  "INSERT INTO conf_entries_written (id, title, created_at) VALUES (1, 'A', '2026-01-01')",
  'CREATE TABLE conf_cards (id INT PRIMARY KEY, doc JSON NOT NULL)',
  'CREATE TABLE conf_boxes (id INT PRIMARY KEY, owner_id INT, room INT, spot INT)',
  'INSERT INTO conf_boxes (id, owner_id, room, spot) VALUES (1, 1, 10, 1)',
  'INSERT INTO conf_boxes (id, owner_id, room, spot) VALUES (2, 2, 10, 2)',
  'INSERT INTO conf_boxes (id, owner_id, room, spot) VALUES (3, 1, 10, 1)',
  'INSERT INTO conf_boxes (id, owner_id, room, spot) VALUES (4, NULL, NULL, NULL)',
  'INSERT INTO conf_boxes (id, owner_id, room, spot) VALUES (5, NULL, NULL, NULL)',
  'INSERT INTO conf_boxes (id, owner_id, room, spot) VALUES (6, NULL, 10, NULL)',
  'CREATE TABLE conf_owners (id INT PRIMARY KEY, name TEXT NOT NULL)',
  "INSERT INTO conf_owners (id, name) VALUES (1, 'Ada')",
  "INSERT INTO conf_owners (id, name) VALUES (2, 'Bob')",
  'CREATE TABLE conf_places (room INT NOT NULL, spot INT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (room, spot))',
  "INSERT INTO conf_places (room, spot, name) VALUES (10, 1, 'left')",
  "INSERT INTO conf_places (room, spot, name) VALUES (10, 2, 'right')",
  'CREATE TABLE conf_seals (id INT PRIMARY KEY, owner_id INT, room INT, spot INT)',
  'INSERT INTO conf_seals (id, owner_id, room, spot) VALUES (1, 1, 10, 2)',
  'INSERT INTO conf_seals (id, owner_id, room, spot) VALUES (2, NULL, NULL, NULL)',
  "CREATE TABLE conf_settings (id INT PRIMARY KEY, label VARCHAR(80) DEFAULT 'unnamed', note VARCHAR(80) DEFAULT 'empty', amount INT DEFAULT 7)",
  "INSERT INTO conf_settings (id, label, note, amount) VALUES (1, 'a', 'n1', 1)",
  "INSERT INTO conf_settings (id, label, note, amount) VALUES (2, 'b', NULL, 2)",
  "INSERT INTO conf_settings (id, label, note, amount) VALUES (3, NULL, 'n3', NULL)",
  'CREATE TABLE conf_rates (k DECIMAL(2,1) PRIMARY KEY, g INT NOT NULL, name VARCHAR(8) NOT NULL)',
  "INSERT INTO conf_rates (k, g, name) VALUES (1.5, 1, 'a'), (2.5, 1, 'b'), (3.5, 2, 'c')",
  'CREATE TABLE conf_rate_uses (id INT PRIMARY KEY, rate_k DECIMAL(2,1) NOT NULL, g INT NOT NULL, name VARCHAR(8) NOT NULL)',
  "INSERT INTO conf_rate_uses (id, rate_k, g, name) VALUES (1, 1.5, 1, 'x'), (2, 1.5, 1, 'y'), (3, 2.5, 1, 'z')",
  'CREATE TABLE conf_sums (id DECIMAL(65,0) PRIMARY KEY, name VARCHAR(8) NOT NULL)',
  `INSERT INTO conf_sums (id, name) VALUES (1${'0'.repeat(39)}, 'a')`,
  `INSERT INTO conf_sums (id, name) VALUES (2${'0'.repeat(39)}, 'b')`,
  `INSERT INTO conf_sums (id, name) VALUES (-1${'0'.repeat(39)}, 'c')`,
  "INSERT INTO conf_sums (id, name) VALUES (5, 'd')",
  'CREATE TABLE conf_lots (id INT PRIMARY KEY, code INT NOT NULL, due INT NOT NULL, at INT NOT NULL, flag INT NOT NULL)',
  'INSERT INTO conf_lots (id, code, due, at, flag) VALUES (1, 1, 1, 1, 1)',
  'INSERT INTO conf_lots (id, code, due, at, flag) VALUES (2, 2, 2, 2, 2)',
  'INSERT INTO conf_lots (id, code, due, at, flag) VALUES (3, 3, 3, 3, 3)',
  'CREATE TABLE conf_lot_notes (id INT PRIMARY KEY, lot_id INT NOT NULL, code VARCHAR(8) NOT NULL, due DATE NOT NULL, at TIMESTAMP(6) NOT NULL, flag BOOLEAN NOT NULL)',
  "INSERT INTO conf_lot_notes (id, lot_id, code, due, at, flag) VALUES (1, 1, 'paid', '2026-06-01', '2026-06-01 03:00:00', TRUE)",
  "INSERT INTO conf_lot_notes (id, lot_id, code, due, at, flag) VALUES (2, 2, '7', '2026-06-02', '2026-06-02 03:00:00', FALSE)",
  "INSERT INTO conf_settings (id, label, note, amount) VALUES (4, NULL, NULL, 4)",
  'CREATE TABLE conf_labels (id INT PRIMARY KEY, kind VARCHAR(8) NOT NULL, label VARCHAR(8) NOT NULL)',
  "INSERT INTO conf_labels (id, kind, label) VALUES (1, 'seven', '7'), (2, 'word', '7abc'), (3, 'no', '0'), (4, 'yes', '1'), (5, 'half', '1.5'), (6, 'yes', 'true'), (7, 'no', 'false'), (8, 'yes', '1.0'), (9, 'no', '0.0')",
  'CREATE TABLE conf_words (word VARCHAR(80) PRIMARY KEY, id INT NOT NULL, note VARCHAR(80) NOT NULL)',
  'CREATE TABLE conf_word_uses (id INT PRIMARY KEY, word VARCHAR(80) NOT NULL)',
  "INSERT INTO conf_words (word, id, note) VALUES ('plain', 1, 'w1')",
  "INSERT INTO conf_words (word, id, note) VALUES (''' OR ''1''=''1', 2, 'w2')",
  "INSERT INTO conf_words (word, id, note) VALUES ('''; DROP TABLE conf_words; --', 3, 'w3')",
  "INSERT INTO conf_words (word, id, note) VALUES ('? $1 :word %s /* \"`', 4, 'w4')",
  "INSERT INTO conf_word_uses (id, word) VALUES (1, 'plain')",
  "INSERT INTO conf_word_uses (id, word) VALUES (2, ''' OR ''1''=''1')",
  "INSERT INTO conf_word_uses (id, word) VALUES (3, '''; DROP TABLE conf_words; --')",
  "INSERT INTO conf_word_uses (id, word) VALUES (4, '? $1 :word %s /* \"`')",
  'CREATE TABLE conf_papers (id INT PRIMARY KEY, doc JSON)',
  'CREATE TABLE conf_names (id INT PRIMARY KEY, name TEXT)',
  "INSERT INTO conf_names (id, name) VALUES (1, 'Ada')",
  'INSERT INTO conf_names (id, name) VALUES (2, NULL)',
  // Integers beyond the safe range of a number and of 64-bit at both ends, and null in each nullable column.
  'CREATE TABLE conf_bigs (id BIGINT PRIMARY KEY, n BIGINT, body TEXT)',
  "INSERT INTO conf_bigs (id, n, body) VALUES (9007199254740993, 9223372036854775807, 'max')",
  'INSERT INTO conf_bigs (id, n, body) VALUES (9007199254740994, NULL, NULL)',
  "INSERT INTO conf_bigs (id, n, body) VALUES (2, -9223372036854775808, '')",
  "INSERT INTO conf_bigs (id, n, body) VALUES (3, 0, 'zero')",
];

// ══════════════════════════════════════════════════════════════════════════════
// THE PIPELINE — declarations → emitted source → bc generate → a bound module.
// ══════════════════════════════════════════════════════════════════════════════

/**
 * The ONE lowering input of this corpus, for one dialect. {@link build} lowers with it for the TS leg, and
 * `gen-livedb.ts` with the SAME one for the modules of the other languages.
 */
// @implements GEN-1, GEN-2
export function lowerSpecFor(dialect: DialectName, config: LimitConfigSpec = {}): LowerSpec {
  return {
    source: join(HERE, 'declarations.ts'),
    behavior: BEHAVIOR,
    dialect,
    leafImport: join(HERE, '../src/scp/leaf-transport.js'),
    ...config,
  };
}

/**
 * The row caps a vector is generated under: they are part of the statements (`LIMIT cap + 1`), so another cap is
 * another module.
 */
// @implements GEN-10
export interface LimitConfigSpec {
  readonly findHardLimit?: number | null;
  readonly hasManyHardLimit?: number | null;
}

/** The cache key: what changes the generated module. */
// @implements GEN-1, GEN-10
function builtKey(dialect: DialectName, config?: LimitConfigSpec): string {
  return `${dialect}:${String(config?.findHardLimit ?? null)}:${String(config?.hasManyHardLimit ?? null)}`;
}

// @implements GEN-1
const builtCache = new Map<string, Promise<GeneratedModule>>();

/** Generate (or reuse) the module for one dialect under one limit config. */
// @implements GEN-1
function built(dialect: DialectName, config?: LimitConfigSpec): Promise<GeneratedModule> {
  const key = builtKey(dialect, config);
  let p = builtCache.get(key);
  if (p === undefined) builtCache.set(key, (p = generatedModule(lowerSpecFor(dialect, config)).then((g) => g.module)));
  return p;
}

// ── the driver TAP: what the leaf transport actually handed the database ──────────────────────

/** One statement observed at the driver contact point, canonically encoded. */
// @implements GEN-2
export interface EncodedStatement {
  readonly sql: string;
  readonly params: readonly EncodedValue[];
}

/** The mutable statement log a seam's tap writes into. */
// @implements GEN-2
type StatementLog = { sql: string; params: unknown[] }[];

/**
 * Wrap the ONE sync driver contact point ({@link SyncConnection}) so every statement is logged AND
 * still executed. What the log holds is therefore the exact driver-bound form of a statement that
 * REALLY RAN: the dynamic (SKIP) WHERE already assembled, `?`→`$N` already rendered, the array
 * params already encoded and their PG casts resolved against the real key set. There is no second
 * renderer anywhere — a render golden is a statement the database answered.
 */
// @implements GEN-2
function tapSync(conn: SyncConnection, log: StatementLog): SyncConnection {
  return {
    execute(sql, params) {
      log.push({ sql, params: [...params] });
      return conn.execute(sql, params);
    },
    executeSafeIntegers(sql, params) {
      log.push({ sql, params: [...params] });
      return conn.executeSafeIntegers(sql, params);
    },
    run(sql, params) {
      log.push({ sql, params: [...params] });
      return conn.run(sql, params);
    },
    inTransaction: () => conn.inTransaction?.() === true,
  };
}

/** The async twin of {@link tapSync}: tap each pooled connection as it is handed out. */
// @implements GEN-2
function tapAsyncPool(pool: AsyncConnectionPool, log: StatementLog): AsyncConnectionPool {
  const originals = new WeakMap<AsyncConnection, AsyncConnection>();
  return {
    async acquire() {
      const real = await pool.acquire();
      const tapped: AsyncConnection = {
        async execute(sql, params, as) {
          log.push({ sql, params: [...params] });
          return real.execute(sql, params, as);
        },
        async run(sql, params) {
          log.push({ sql, params: [...params] });
          return real.run(sql, params);
        },
      };
      originals.set(tapped, real);
      return tapped;
    },
    release(conn, destroy) {
      return pool.release(originals.get(conn) ?? conn, destroy);
    },
  };
}

// ── the EXEC seam: one live database per dialect ──────────────────────────────────────────────

// @implements GEN-2, CONF-1
const PG_CONFIG = {
  host: process.env.TEST_DB_HOST || 'localhost',
  port: parseInt(process.env.TEST_DB_PORT || '5433', 10),
  database: process.env.TEST_DB_NAME || 'testdb',
  user: process.env.TEST_DB_USER || 'testuser',
  password: process.env.TEST_DB_PASSWORD || 'testpass',
};
// @implements GEN-2, CONF-1
const MYSQL_CONFIG = {
  host: process.env.TEST_MYSQL_HOST || 'localhost',
  port: parseInt(process.env.TEST_MYSQL_PORT || '3307', 10),
  database: process.env.TEST_MYSQL_DB || 'testdb',
  user: process.env.TEST_MYSQL_USER || 'testuser',
  password: process.env.TEST_MYSQL_PASSWORD || 'testpass',
  allowPublicKeyRetrieval: true, // MySQL 8 default auth without TLS, against the local test server only
};

// @implements GEN-2, CONF-1
let pgPool: PgPool | undefined;
// @implements GEN-2, CONF-1
let myPool: mysql.Pool | undefined;

/** Release the live PG / MySQL pools (a runner MUST call this, or the process keeps their sockets). */
// @implements GEN-2, CONF-1
export async function closeLiveConnections(): Promise<void> {
  seeded.clear();
  if (pgPool !== undefined) {
    const p = pgPool;
    pgPool = undefined;
    await p.end();
  }
  if (myPool !== undefined) {
    const p = myPool;
    myPool = undefined;
    await p.end();
  }
}

/** Build a fresh in-memory SQLite from a schema/seed statement list. */
// @implements GEN-2, CONF-1
function seedDb(schema: readonly string[]): InstanceType<typeof Database> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  for (const stmt of schema) db.exec(stmt);
  return db;
}

/**
 * ONE call through the pipeline: what the module returned (or THREW) plus every statement the
 * transport handed the driver during it. The throw is DATA, not control flow, because a guard vector's
 * evidence is precisely "these statements ran, then it threw this" — a relation cap trips INSIDE the
 * generated call (the `executeSQL` leaf), so an exception that unwound past the tap would take the
 * statement log with it. Both vector kinds read this one shape.
 */
// @implements GEN-2
interface CallOutcome {
  readonly result: unknown;
  readonly statements: EncodedStatement[];
  /** The error the call raised, or `undefined` when it returned normally. */
  readonly thrown?: unknown;
}

/** A freshly seeded database for ONE dialect, with the generated module bound to it. */
// @implements GEN-2
interface Seam {
  /** Call a generated method, a write in a transaction of its own. Never throws — see {@link CallOutcome}. */
  call(entry: string, input: Record<string, unknown>, writes?: boolean): Promise<CallOutcome>;
  /** Run an assertion query straight through the same execution seam. */
  query(sql: string): Promise<Record<string, unknown>[]>;
  close(): Promise<void>;
}

/** Build the seam over an already-built module + a tapped execution context. */
// @implements GEN-2
function seamOver(
  log: StatementLog,
  invoke: (entry: string, input: Record<string, unknown>) => unknown,
  inTransaction: (body: () => Promise<CallOutcome>) => Promise<CallOutcome>,
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  close: () => Promise<void>,
): Seam {
  return {
    async call(entry, input, writes = false) {
      const body = async (): Promise<CallOutcome> => {
        // The tap logs the seed/DDL, BEGIN/COMMIT and the assertion queries too, so a call's statements are
        // the slice it appended — never a guess about which log entries belong to it.
        const from = log.length;
        let result: unknown;
        let thrown: unknown;
        try {
          result = await invoke(entry, input);
        } catch (e) {
          thrown = e instanceof Error && e.cause !== undefined ? e.cause : e; // the failure the leaf raised
        }
        const statements = log.slice(from).map((s) => ({ sql: s.sql, params: s.params.map(encodeValue) }));
        return { result, statements, ...(thrown !== undefined ? { thrown } : {}) };
      };
      if (!writes) return body();
      // A call that fails takes back what it wrote before.
      let outcome: CallOutcome | undefined;
      try {
        return await inTransaction(async () => {
          outcome = await body();
          if (outcome.thrown !== undefined) throw outcome.thrown;
          return outcome;
        });
      } catch (e) {
        if (outcome?.thrown === undefined) throw e;
        return outcome;
      }
    },
    query,
    close,
  };
}

/** The rows of each assertion query. */
// @implements GEN-2
async function statesOf(seam: Seam, queries: readonly string[]): Promise<{ readonly query: string; readonly rows: EncodedValue }[]> {
  const states = [];
  for (const query of queries) states.push({ query, rows: encodeValue(await seam.query(query)) });
  return states;
}

/** The tables with a type that has another name in each database: made after {@link SCHEMA}. */
// @implements GEN-2, GEN-12-5
export const OWN_SCHEMA: Readonly<Record<DialectName, readonly string[]>> = {
  sqlite: [...payers({ amount: ['DECIMAL(10,1)', 'DECIMAL(10,2)'], at: ['TEXT', 'TEXT'], code: ['CHAR(4)', 'CHAR(6)'], uid: 'TEXT' }), ...files('BLOB'), ...blobs('BLOB', (hex) => `X'${hex}'`), ...tokens('BLOB', (hex) => `X'${hex}'`), ...samples({ amount: 'TEXT', time: 'TEXT', day: 'TEXT', uid: 'TEXT', json: 'TEXT', texts: 'TEXT', ints: 'TEXT', numbers: 'TEXT', flags: 'TEXT', times: 'TEXT' })],
  postgres: [...payers({ amount: ['DECIMAL(10,1)', 'DECIMAL(10,2)'], at: ['TIMESTAMP(3)', 'TIMESTAMP(6)'], code: ['CHAR(4)', 'CHAR(6)'], uid: 'UUID' }), ...files('BYTEA'), ...blobs('BYTEA', (hex) => `'\\x${hex}'`), ...tokens('BYTEA', (hex) => `'\\x${hex}'`), ...samples({ amount: 'NUMERIC(38,2)', time: 'TIMESTAMP(3)', day: 'DATE', uid: 'UUID', json: 'JSON', texts: 'TEXT[]', ints: 'INTEGER[]', numbers: 'NUMERIC[]', flags: 'BOOLEAN[]', times: 'TIMESTAMP[]' })],
  mysql: [...payers({ amount: ['DECIMAL(10,1)', 'DECIMAL(10,2)'], at: ['DATETIME(3)', 'DATETIME(6)'], code: ['CHAR(4)', 'CHAR(6)'], uid: 'CHAR(36)' }), ...files('BLOB'), ...blobs('VARBINARY(16)', (hex) => `X'${hex}'`), ...tokens('VARBINARY(16)', (hex) => `X'${hex}'`), ...samples({ amount: 'DECIMAL(38,2)', time: 'DATETIME(3)', day: 'DATE', uid: 'VARCHAR(36)', json: 'JSON', texts: 'JSON', ints: 'JSON', numbers: 'JSON', flags: 'JSON', times: 'JSON' })],
};

// Fixed tables have explicit keys and no sequences or foreign keys. Vectors change rows only.
// @implements GEN-2, CONF-1
export function resetStatements(dialect: DialectName): string[] {
  const tables: string[] = [];
  const rows: string[] = [];
  for (const sql of [...SCHEMA, ...OWN_SCHEMA[dialect]]) {
    if (sql.startsWith('INSERT INTO ')) rows.push(sql);
    else if (sql.startsWith('DROP TABLE IF EXISTS ')) {
      const table = sql.slice('DROP TABLE IF EXISTS '.length);
      if (dialect === 'postgres') tables.push(table);
      else rows.push(`DELETE FROM ${table}`);
    } else if (!/^(CREATE TABLE |CREATE VIEW |DROP VIEW IF EXISTS )/.test(sql)) throw new Error(`Unknown fixture statement: ${sql}`);
  }
  // Repeated DELETE leaves dead tuples in PostgreSQL. Start with fresh heaps as
  // the original CREATE did, without rebuilding the schema or changing the oracle.
  return dialect === 'postgres' ? [`TRUNCATE TABLE ${tables.join(', ')}`, ...rows] : rows;
}

// @implements GEN-2, CONF-1
const seeded = new Map<DialectName, string[]>();

// @implements GEN-2, CONF-1
async function seedLive(dialect: DialectName, execute: (sql: string) => Promise<unknown>): Promise<void> {
  const reset = seeded.get(dialect);
  for (const sql of reset ?? [...SCHEMA, ...OWN_SCHEMA[dialect]]) await execute(sql);
  if (!reset && dialect !== 'sqlite') seeded.set(dialect, resetStatements(dialect));
}

/** Two tables whose columns of a name are of one kind, of another number of digits or length each. */
// @implements GEN-2, REL-1
function payers(t: Readonly<{ amount: readonly string[]; at: readonly string[]; code: readonly string[]; uid: string }>): string[] {
  const rows = [
    ["(1, 1.0, '2026-01-02 03:04:05.12', 'b', '0B0E0F6E-0000-4000-8000-0000000000AA', 'ab', '1.0', 1)", "(2, 2.5, '2026-01-02 03:04:06', 'c', '0b0e0f6e-0000-4000-8000-0000000000bb', 'cd', '2.5', 1)", "(3, 7.5, '2026-01-02 03:04:08', 'n', '0b0e0f6e-0000-4000-8000-0000000000dd', 'no', '7.5', 2)"],
    ["(11, 1.00, '2026-01-02 03:04:05.12', 'b', '0b0e0f6e-0000-4000-8000-0000000000aa', 'AB', '1.00', 1)", "(12, 2.50, '2026-01-02 03:04:06', 'c', '0b0e0f6e-0000-4000-8000-0000000000bb', 'cd', '2.5', 1)", "(13, 9.25, '2026-01-02 03:04:07', 'z', '0b0e0f6e-0000-4000-8000-0000000000cc', 'zz', '9', 1)", "(14, 8.75, '2026-01-02 03:04:09', 'q', '0b0e0f6e-0000-4000-8000-0000000000ee', 'ab', '8', 2)"],
  ];
  return ['conf_payers', 'conf_payments'].flatMap((name, i) => [
    `DROP TABLE IF EXISTS ${name}`,
    `CREATE TABLE ${name} (id INT PRIMARY KEY, amount ${t.amount[i]}, at ${t.at[i]}, code ${t.code[i]}, uid ${t.uid}, word VARCHAR(8), exact VARCHAR(8), part INT)`,
    ...rows[i].map((row) => `INSERT INTO ${name} (id, amount, at, code, uid, word, exact, part) VALUES ${row}`),
  ]);
}

/** The tables of a column of each kind, and of a key of an integer and a time. */
// @implements GEN-2, COL-8
function samples(t: Readonly<Record<'amount' | 'time' | 'day' | 'uid' | 'json' | 'texts' | 'ints' | 'numbers' | 'flags' | 'times', string>>): string[] {
  return [
    'DROP TABLE IF EXISTS conf_column_samples',
    `CREATE TABLE conf_column_samples (id INT PRIMARY KEY, n BIGINT, body TEXT, ratio DOUBLE PRECISION, amount ${t.amount}, flag BOOLEAN, at ${t.time} NULL, day ${t.day}, uid ${t.uid}, data ${t.json}, texts ${t.texts}, ints ${t.ints}, numbers ${t.numbers}, flags ${t.flags}, times ${t.times}, raw TEXT)`,
    'DROP TABLE IF EXISTS conf_key_samples',
    `CREATE TABLE conf_key_samples (n BIGINT NOT NULL, at ${t.time} NOT NULL, PRIMARY KEY (n, at))`,
  ];
}

// @implements GEN-2, GEN-12-5
function files(bytes: string): string[] {
  return ['DROP TABLE IF EXISTS conf_files', `CREATE TABLE conf_files (id INT PRIMARY KEY, body ${bytes})`];
}

/** A key of bytes and a number: two rows have the same bytes, and two the same number and bytes that differ in the last one. */
// @implements GEN-2
function blobs(bytes: string, literal: (hex: string) => string): string[] {
  const rows = [['00FF80', 1, 'a'], ['00FF80', 2, 'b'], ['00FF81', 1, 'c'], ['00', 1, 'd']] as const;
  return [
    'DROP TABLE IF EXISTS conf_blobs', `CREATE TABLE conf_blobs (data ${bytes} NOT NULL, part INT NOT NULL, note TEXT, PRIMARY KEY (data, part))`,
    ...rows.map(([data, part, note]) => `INSERT INTO conf_blobs (data, part, note) VALUES (${literal(data)}, ${part}, '${note}')`),
  ];
}

/** Two tables with a column of bytes, null in one row of each: the bytes of a token are those of two uses, and those of a use of no token. */
// @implements GEN-2, REL-1, GEN-12-5
function tokens(bytes: string, literal: (hex: string) => string): string[] {
  const rows = { conf_tokens: [[1, '00FF80', 1], [2, '00FF81', 1], [3, null, 2], [4, '00', 2]], conf_token_uses: [[11, '00FF80', 1], [12, '00FF80', 2], [13, '00FF81', 2], [14, '00FF82', 1], [15, null, 1]] } as const;
  return Object.entries(rows).flatMap(([table, of]) => [
    `DROP TABLE IF EXISTS ${table}`, `CREATE TABLE ${table} (id INT PRIMARY KEY, token ${bytes}, part INT NOT NULL)`,
    ...of.map(([id, token, part]) => `INSERT INTO ${table} (id, token, part) VALUES (${id}, ${token === null ? 'NULL' : literal(token)}, ${part})`),
  ]);
}

/** The value of `given`: of each row the declared columns that are selected, which the types of the other languages have, and the relations `uses`. */
// @implements GEN-2, REL-8
async function readUses(given: unknown, uses: Uses): Promise<unknown> {
  if (Array.isArray(given)) {
    const rows = [];
    for (const row of given) rows.push(await readUses(row, uses));
    return rows;
  }
  if (given === null) return null;
  const row = given as Record<string, unknown>;
  const all = (row.constructor as unknown as { readonly SELECT_COLUMN: string }).SELECT_COLUMN === '*';
  const read: Record<string, unknown> = Object.fromEntries([...getColumnMeta(row.constructor)!.keys()].filter((name) => all || row[name] !== undefined).map((name) => [name, row[name] ?? null]));
  for (const name of Object.keys(uses).sort()) read[name] = await readUses(await row[name], uses[name]);
  return read;
}

/** The methods of the class, by name. */
// @implements GEN-1
type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>;

// @implements GEN-1, GEN-8
const boundCache = new Map<string, Promise<Methods>>();

/** The generated methods in the place of the written ones, on the connections of `DBModel` (`bindBehaviors`). */
// @implements GEN-1, GEN-8
function bound(dialect: DialectName): Promise<Methods> {
  let p = boundCache.get(dialect);
  if (p === undefined) boundCache.set(dialect, (p = bind(dialect)));
  return p;
}

// @implements GEN-1, GEN-8
async function bind(dialect: DialectName): Promise<Methods> {
  const written = (await import(pathToFileURL(join(HERE, 'declarations.ts')).href) as Record<string, Methods>)[BEHAVIOR];
  const own = Object.fromEntries(Object.getOwnPropertyNames(written).filter((name) => typeof written[name] === 'function').map((name) => [name, written[name]]));
  const { leafImport, ...spec } = lowerSpecFor(dialect);
  const out = join(HERE, '.generated', `${BEHAVIOR}-bound-${dialect}-${process.pid}.ts`);
  await generateBehaviors({ ...spec, leafImport, lang: 'typescript', out, runtimeImport: join(HERE, '../src/index.js') });
  await import(pathToFileURL(out).href);
  const generated = Object.fromEntries(Object.keys(own).map((name) => [name, written[name]]));
  Object.assign(written, own);
  return generated;
}

/**
 * The generated methods on the connections of `DBModel`: a relation is read of a model when it is used, and the module
 * alone, bound to no model, gives rows. The statements are those the driver sends.
 */
// @implements GEN-2, REL-8
async function modelsSeam(dialect: DialectName, uses: Uses): Promise<Seam> {
  const log: StatementLog = [];
  const none = (): void => undefined;
  const debug = (text: string, params?: unknown): void => void (text.startsWith('SQL: ') && log.push({ sql: text.slice(5), params: [...(params as unknown[])] }));
  const config = { sqlite: { driver: 'sqlite', database: ':memory:' }, postgres: PG_CONFIG, mysql: { driver: 'mysql', ...MYSQL_CONFIG, mysql2: { allowPublicKeyRetrieval: true } } }[dialect] as DBConfig;
  DBModel.setConfig(config, { logger: { debug, info: none, warn: none, error: none } });
  await seedLive(dialect, (sql) => DBModel.execute(sql));
  const methods = await bound(dialect);
  return seamOver(
    log,
    async (entry, input) => {
      const given = await methods[entry](...Object.values(input));
      const first = await readUses(given, uses);
      const again = await readUses(given, uses);
      if (!eq(encodeValue(first), encodeValue(again))) throw new Error('a relation read again is another');
      return first;
    },
    (body) => body(),
    async (sql) => (await DBModel.execute(sql)).rows,
    closeAllPools,
  );
}

/** Does the input hold a bigint? A JSON number is no integer past 2^53: such an input goes to the typed methods, where every integer is a bigint. */
// @implements GEN-2
function holdsBigint(v: unknown): boolean {
  return typeof v === 'bigint' || (v !== null && typeof v === 'object' && Object.values(v).some(holdsBigint));
}

// @implements GEN-2, CONF-1
async function seamFor(dialect: DialectName, config?: LimitConfigSpec): Promise<Seam> {
  const module = await built(dialect, config);
  const log: StatementLog = [];
  if (dialect === 'sqlite') {
    const db = seedDb([...SCHEMA, ...OWN_SCHEMA.sqlite]);
    const ctx = contextForConnection(tapSync(connectionForDriver(db as never), log));
    const leaves = leafHandlers({ exec: ctx, dialect });
    const [facade, typed] = [module.bindJson(leaves), module.bind(leaves)];
    return seamOver(
      log,
      (entry, input) => (holdsBigint(input) ? typed : facade)[entry](input),
      async (body) => {
        db.exec('BEGIN');
        try {
          const outcome = await body();
          db.exec('COMMIT');
          return outcome;
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
      // `executeSafe`, not `execute`: the runtime's read path reads INTEGER columns in bc's `int` model
      // on every dialect, so a state-assertion query must too or §10 sees a dialect difference that the
      // behaviour does not have.
      (sql) => Promise.resolve(executeSafe(ctx, sql, [])),
      () => {
        db.close();
        return Promise.resolve();
      },
    );
  }
  // The read-path de-box knobs the LIBRARY owns (#59), applied exactly as a production consumer
  // applies them: without them `pg` hands over a JS Date and `mysql2` a JS Date for a TIMESTAMP
  // column, and the `date → 'YYYY-MM-DD HH:MM:SS'` contract of the typedRows projection (#137)
  // cannot hold. They are part of the artifact under test, not harness convenience.
  const pool =
    dialect === 'postgres'
      ? pgConnectionPool((pgPool ??= (configurePgDeboxTypeParsers(pgTypes), new PgPool(PG_CONFIG))) as never)
      : mysqlConnectionPool((myPool ??= mysql.createPool({ ...MYSQL_CONFIG, ...mysqlDeboxPoolOptions, connectionLimit: 4 })) as never);
  const ctx = new PooledAsyncContext(tapAsyncPool(pool, log));
  await seedLive(dialect, (sql) => runAsync(ctx, sql, []));
  const leaves = leafHandlersAsync({ execAsync: ctx, dialect });
  const [facade, typed] = [module.bindJsonAsync(leaves), module.bindAsync(leaves)];
  return seamOver(log, (entry, input) => (holdsBigint(input) ? typed : facade)[entry](input), (body) => transaction(ctx, body, {}, dialect), (sql) => executeAsync(ctx, sql, []), () => Promise.resolve());
}

// ══════════════════════════════════════════════════════════════════════════════
// CONTENT-LEVEL relation assertions (#150 — a count-only check is not a check).
// ══════════════════════════════════════════════════════════════════════════════

/**
 * The relation CONTENT contract of a vector: `relation path → the exact field names every child at
 * that path must carry`. A path is dot-separated from the root row (`posts.tags` = the tags of each
 * post of each root user).
 */
// @implements GEN-14
export type RelationFields = Readonly<Record<string, readonly string[]>>;

/** Collect every child object at `path` (arrays flattened, `null`/absent skipped). */
// @implements GEN-14
function childrenAt(rows: unknown, path: readonly string[]): Record<string, unknown>[] {
  let level = Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
  for (const seg of path) {
    const next: Record<string, unknown>[] = [];
    for (const row of level) {
      const v = row === null || typeof row !== 'object' ? undefined : row[seg];
      if (Array.isArray(v)) next.push(...(v as Record<string, unknown>[]).filter((c) => c !== null && typeof c === 'object'));
      else if (v !== null && typeof v === 'object') next.push(v as Record<string, unknown>);
    }
    level = next;
  }
  return level;
}

/**
 * Assert the CONTENT of a materialized relation graph. Returns the violations (empty ⇒ conformant).
 *
 * Three checks, each of which the #150 defect fails:
 *  1. the path must materialize at least ONE child object (an all-empty graph is not evidence);
 *  2. every child's field set must be EXACTLY the declared one (an empty struct `{}` fails);
 *  3. every declared field must be non-null in at least one child (a struct of nulls fails).
 *
 * A row-count assertion satisfies none of them, which is the point.
 */
// @implements GEN-14
export function checkRelationContent(rows: unknown, spec: RelationFields): string[] {
  const problems: string[] = [];
  for (const [path, fields] of Object.entries(spec)) {
    const children = childrenAt(rows, path.split('.'));
    if (children.length === 0) {
      problems.push(`relation '${path}': no child object materialized — a row-count assertion would still pass`);
      continue;
    }
    const want = [...fields].sort();
    children.forEach((child, i) => {
      const got = Object.keys(child).sort();
      if (got.join(',') !== want.join(',')) {
        problems.push(`relation '${path}'[${i}]: fields {${got.join(', ')}} != declared {${want.join(', ')}}`);
      }
    });
    for (const f of want) {
      if (!children.some((c) => c[f] !== undefined && c[f] !== null)) {
        problems.push(`relation '${path}': field '${f}' is absent/null in EVERY child (an empty struct)`);
      }
    }
  }
  return problems;
}

// ══════════════════════════════════════════════════════════════════════════════
// Vector shapes
// ══════════════════════════════════════════════════════════════════════════════

/**
 * An exec vector: the endpoint executed end-to-end against a real database. It carries BOTH axes,
 * because they are one execution: the statements the transport handed the driver (the render
 * golden) and what came back (the result / DB state).
 */
// @implements GEN-2, GEN-15
export interface ExecVector {
  readonly name: string;
  readonly kind: 'exec';
  readonly dialect: DialectName;
  readonly entry: string;
  readonly input: EncodedValue;
  readonly config?: LimitConfigSpec;
  /** The logical case — the SAME id across dialects (§10 cross-check anchor). */
  readonly case: string;
  /** Every statement the call issued, in order, in the driver-bound form. */
  readonly expectedStatements: readonly EncodedStatement[];
  /** The FULL materialized result (nested relation children included). */
  readonly expectedResult: EncodedValue;
  /** The relation CONTENT contract (#150) — asserted, never just counted. */
  readonly relationFields?: RelationFields;
  /** {@link ExecCase.uses}: the statements and the result have them. */
  readonly uses?: Uses;
  /** DB state after a write, queried through the same execution seam. */
  readonly expectedDbState?: readonly { readonly query: string; readonly rows: EncodedValue }[];
  /** The conditions of the requirements that this vector shows, by itself or with the others of the same number. */
  readonly verifies?: readonly string[];
}

/**
 * An EXPECT-ERROR vector: a read that goes over a row cap. The statement that reads the rows asks for one more than the
 * cap (`LIMIT cap + 1`), and the transport raises when it gets it — so `expectedStatements` ends at that statement: a
 * relation level below never runs. Without an `expectedError` it is a value its declared type does not hold, or no page is: the call
 * fails, with the error of its own language.
 */
// @implements GEN-10, LIMIT-1
export interface ExpectErrorVector {
  readonly name: string;
  readonly kind: 'expect-error';
  readonly dialect: DialectName;
  readonly entry: string;
  readonly input: EncodedValue;
  readonly config: LimitConfigSpec;
  readonly case: string;
  /** Of a write: what the tables hold after the call failed. */
  readonly expectedDbState?: ExecVector['expectedDbState'];
  /** Every statement the read issued, up to the one that went over. */
  readonly expectedStatements: readonly EncodedStatement[];
  readonly expectedError?: {
    readonly name: 'LimitExceededError';
    readonly limit: number;
    readonly count: number;
    readonly context: 'find' | 'relation';
    readonly model?: string;
    /** The relation NAME — `relation` context only. */
    readonly relation?: string;
  };
  /** The conditions of the requirements that this vector shows, by itself or with the others of the same number. */
  readonly verifies?: readonly string[];
}

/** A dialect-primitive vector: the `orderByNulls` NULLS-ordering emulation. */
// @implements COND-11
export interface DialectVector {
  readonly name: string;
  readonly kind: 'dialect';
  readonly dialect: DialectName;
  readonly primitive: 'orderByNulls';
  readonly args: { readonly expr: string; readonly dir: 'ASC' | 'DESC'; readonly nulls: 'FIRST' | 'LAST' };
  readonly expected: string;
}

// @implements GEN-2, GEN-15
export type Vector = ExecVector | ExpectErrorVector | DialectVector;

/** A named suite file of vectors (one JSON per file). */
// @implements GEN-2, GEN-15
export interface Suite {
  readonly suite: string;
  readonly corpusVersion: number;
  readonly note: string;
  readonly vectors: readonly Vector[];
}

// ══════════════════════════════════════════════════════════════════════════════
// The CASES — declared once, generated for every dialect.
// ══════════════════════════════════════════════════════════════════════════════

/** Relations by name, with those read of their rows. */
// @implements GEN-2, REL-8
export interface Uses {
  readonly [relation: string]: Uses;
}

// @implements GEN-2
interface ExecCase {
  readonly id: string;
  readonly entry: string;
  readonly input: Record<string, unknown>;
  /** A write case mutates: it runs in a transaction, and its DB state is part of the vector. */
  readonly writes?: boolean;
  /** The relations read of the rows after the method gave them, those of a row in the order of their names, and all of them twice. */
  readonly uses?: Uses;
  readonly relationFields?: RelationFields;
  readonly dbState?: readonly string[];
  readonly config?: LimitConfigSpec;
  /** Why the rows are not the same on every dialect: each has its own in its vector. */
  readonly differs?: string;
  /** The conditions of the requirements that this case shows, by itself or with the others of the same number. The test that runs the corpus, in each language, names them in its `@verifies`. */
  readonly verifies?: readonly string[];
}

// @implements GEN-2
const POSTS_STATE = 'SELECT id, author_id, title, status, created_at FROM conf_posts ORDER BY id';
// @implements GEN-2
const TAGS_STATE = 'SELECT id, post_id, label FROM conf_tags ORDER BY id';
// @implements GEN-2
const NOTES_STATE = 'SELECT id, author_id, body, archived FROM conf_notes ORDER BY id';
// @implements GEN-2
const DOCS_STATE = 'SELECT doc_id, title FROM conf_docs ORDER BY doc_id';
/** Which fields each document has: a server writes a JSON text in its own way. */
// @implements GEN-2
const CARDS_STATE = `SELECT id, ${['title', 'phone', 'mark', 'place', 'city', 'zip'].map((k) => `CASE WHEN CAST(doc AS CHAR(200)) LIKE '%"${k}"%' THEN 1 ELSE 0 END AS has_${k}`).join(', ')} FROM conf_cards ORDER BY id`;
// @implements GEN-2
const FILES_STATE = 'SELECT id, LENGTH(body) AS bytes FROM conf_files ORDER BY id';
// @implements GEN-2
const LINES_STATE = 'SELECT order_id, line_no, sku FROM conf_lines ORDER BY order_id, line_no';
// @implements GEN-2
const STAMPS_STATE = "SELECT id FROM conf_stamps WHERE at = '2026-06-01 04:30:00' ORDER BY id";
// @implements GEN-2
const STAMP_IDS_STATE = 'SELECT id FROM conf_stamps ORDER BY id';
// @implements GEN-2
const ACCOUNTS_STATE = 'SELECT account_id, mail_addr, display_name, constructor FROM conf_accounts ORDER BY account_id';
// @implements GEN-2
const PHRASES_STATE = 'SELECT id, body FROM conf_phrases ORDER BY id';

/** Texts that a pattern of `%`, `_` and `\` tells apart only when it is escaped. */
// @implements GEN-2
const PHRASES = [{ id: 1, body: '50% off' }, { id: 2, body: '500 off' }, { id: 3, body: 'a_b\\c' }, { id: 4, body: 'axb\\c' }, { id: 5, body: 'a_bc' }];

// @implements GEN-2
const EXEC_CASES: readonly ExecCase[] = [
  { id: 'posts: author page', entry: 'posts', input: { authorId: 1 }, verifies: ['FR-022-02', 'FR-029-01', 'COND-1-01', 'COND-1-02', 'CRUD-1', 'CRUD-1-01'] },
  { id: 'postsTop: explicit LIMIT 2', entry: 'postsTop', input: {} },
  { id: 'postsFrom: explicit LIMIT 2 OFFSET 1', entry: 'postsFrom', input: {}, verifies: ['COND-3-01'] },
  // #161 — the SAME emitted statement, two different windows: a baked count could not produce both.
  { id: 'page: bound LIMIT/OFFSET (first window)', entry: 'page', input: { limit: 2, offset: 0 } },
  { id: 'page: bound LIMIT/OFFSET (second window, same statement)', entry: 'page', input: { limit: 2, offset: 1 } },
  { id: 'pageGiven: neither LIMIT nor OFFSET', entry: 'pageGiven', input: {}, verifies: ['COND-3', 'COND-3-01'] },
  { id: 'pageGiven: LIMIT 0', entry: 'pageGiven', input: { limit: 0 }, verifies: ['COND-3', 'COND-3-01'] },
  { id: 'pageGiven: LIMIT alone', entry: 'pageGiven', input: { limit: 2 }, verifies: ['COND-3', 'COND-3-01'] },
  { id: 'pageGiven: LIMIT 0 with OFFSET', entry: 'pageGiven', input: { limit: 0, offset: 1 }, verifies: ['COND-3', 'COND-3-01'] },
  { id: 'pageGiven: LIMIT with OFFSET 0', entry: 'pageGiven', input: { limit: 2, offset: 0 }, verifies: ['COND-3', 'COND-3-01'] },
  { id: 'pageGiven: LIMIT with OFFSET', entry: 'pageGiven', input: { limit: 2, offset: 1 }, verifies: ['COND-3', 'COND-3-01'] },
  { id: 'pageGiven: a LIMIT of its own is not capped by findHardLimit', entry: 'pageGiven', input: { limit: 2 }, config: { findHardLimit: 1 }, verifies: ['FR-031-06', 'COND-3', 'COND-3-01'] },
  { id: 'postsByIds: IN-list (non-empty)', entry: 'postsByIds', input: { ids: [10, 12] }, verifies: ['COND-1-01'] },
  { id: 'postsByIds: IN-list (EMPTY key set is legal)', entry: 'postsByIds', input: { ids: [] }, verifies: ['FR-002-04'] },
  { id: 'postsByIdsJoined: keys with a join and a page', entry: 'postsByIdsJoined', input: { ids: [10, 11, 12], limit: 2 }, verifies: ['CRUD-1-02'] },
  { id: 'postsByIdsJoined: no key', entry: 'postsByIdsJoined', input: { ids: [], limit: 2 }, verifies: ['FR-002-04', 'CRUD-1-02'] },
  { id: 'pageOfAuthors: a list with a page', entry: 'pageOfAuthors', input: { authorIds: [1, 2], limit: 2, offset: 0 }, verifies: ['FR-002-01'] },
  { id: 'pageOfAuthors: a value twice, and one of no row, from an offset', entry: 'pageOfAuthors', input: { authorIds: [2, 1, 2, 9], limit: 2, offset: 1 }, verifies: ['FR-002-01'] },
  { id: 'pageOfAuthors: more than there is, with a condition left in', entry: 'pageOfAuthors', input: { authorIds: [1, 2], limit: 10, offset: 0, status: 'live' }, verifies: ['FR-002-01'] },
  { id: 'pageOfAuthors: an empty list', entry: 'pageOfAuthors', input: { authorIds: [], limit: 2, offset: 0 }, verifies: ['FR-002-04'] },
  { id: 'lastOfStatuses: a list of texts', entry: 'lastOfStatuses', input: { statuses: ['live', 'draft', 'none'] }, verifies: ['FR-002-01'] },
  { id: 'firstNotesOf: a list on a model with a default filter', entry: 'firstNotesOf', input: { authorIds: [1, 2] }, verifies: ['FR-002-01'] },
  { id: 'feed: both optional predicates absent (SKIP drop)', entry: 'feed', input: { authorId: 1 }, verifies: ['FR-013-01', 'FR-025-01'] },
  { id: 'feed: status present, since absent', entry: 'feed', input: { authorId: 1, status: 'draft' }, verifies: ['FR-013-01', 'FR-025-01'] },
  { id: 'feed: since present, status absent', entry: 'feed', input: { authorId: 1, since: '2026-03-01' }, verifies: ['FR-013-01', 'FR-025-01'] },
  { id: 'feed: both present', entry: 'feed', input: { authorId: 1, status: 'live', since: '2026-01-01' }, verifies: ['FR-013-01', 'COND-1-01'] },
  // #200 — SKIP × a BOUND page: the survivors' params splice into the MIDDLE of the base params
  // (`author_id` binds before the clause, `LIMIT`/`OFFSET` after it). `minId` is an INT, so every
  // mis-placement stays type-valid and shows up as a DIFFERENT ROW SET — the only thing that catches
  // it, since PostgreSQL renumbers `?`→`$N` after assembly and the statement TEXT looks right either
  // way. With authorId=1, minId=2, limit=1, offset=0 the correct binding yields post 10, while
  // binding the fragment first yields post 12 (author 2), binding it last yields nothing (LIMIT 0
  // OFFSET 2), and counting one page param instead of two yields both posts.
  { id: 'pagedFeed: bound page, both optional predicates absent (SKIP drop)', entry: 'pagedFeed', input: { authorId: 1, limit: 1, offset: 1 }, verifies: ['FR-013-01'] },
  { id: 'pagedFeed: bound page + an INT optional cursor (params splice mid-list)', entry: 'pagedFeed', input: { authorId: 1, minId: 2, limit: 1, offset: 0 }, verifies: ['FR-013-01'] },
  { id: 'pagedFeed: same statement, second window (the page still moves under a surviving fragment)', entry: 'pagedFeed', input: { authorId: 1, minId: 2, limit: 1, offset: 1 }, verifies: ['FR-013-01'] },
  { id: 'pagedFeed: bound page + both optional predicates', entry: 'pagedFeed', input: { authorId: 1, minId: 2, status: 'draft', limit: 1, offset: 0 }, verifies: ['FR-013-01'] },
  // #198 / #202 — the statement's HEAD / TAIL split is DECLARED by the builder that emitted it, so the
  // transport concatenates instead of scanning the finished text for the WHERE boundary. These four
  // endpoints are the shapes a scan got wrong, and none of them could be DECLARED before: `order` never
  // carried a quoted `?` or ` WHERE ` in this corpus, a read with only optional predicates never existed,
  // and SKIP × a QUERY view was a hard emitter REJECT (its CTE's own tail took the splice position).
  //
  // `optionalOnlyFeed` — a head with NO WHERE: the first survivor OPENS one. All three arms.
  { id: 'optionalOnlyFeed: BOTH optional predicates absent (no WHERE at all)', entry: 'optionalOnlyFeed', input: {}, verifies: ['FR-013-01', 'FR-025-06'] },
  { id: 'optionalOnlyFeed: one surviving fragment OPENS the WHERE', entry: 'optionalOnlyFeed', input: { authorId: 1 }, verifies: ['FR-013-01', 'FR-025-06'] },
  { id: 'optionalOnlyFeed: two surviving fragments — the second joins with AND', entry: 'optionalOnlyFeed', input: { authorId: 1, status: 'live' }, verifies: ['FR-013-01', 'FR-025-06'] },
  // `eitherFeed` — an `or()` whose conditions are left out one by one: the statement is DBModel's for each call.
  { id: 'eitherFeed: every condition of the or() is left out', entry: 'eitherFeed', input: {}, verifies: ['GEN-19-02', 'FR-025-06'] },
  { id: 'eitherFeed: the first of two groups', entry: 'eitherFeed', input: { authorId: 2 }, verifies: ['GEN-19-02', 'FR-025-06'] },
  { id: 'eitherFeed: one of the two conditions of the second group', entry: 'eitherFeed', input: { status: 'live' }, verifies: ['GEN-19-02', 'FR-025-06'] },
  { id: 'eitherFeed: one of each group', entry: 'eitherFeed', input: { authorId: 2, status: 'live' }, verifies: ['GEN-19-02', 'FR-025-06'] },
  { id: 'eitherFeed: the other condition of the second group', entry: 'eitherFeed', input: { title: 'a2' }, verifies: ['GEN-19-02', 'FR-025-06'] },
  { id: 'eitherFeed: the first group and the other condition of the second', entry: 'eitherFeed', input: { authorId: 2, title: 'a2' }, verifies: ['GEN-19-02', 'FR-025-06'] },
  { id: 'eitherFeed: the second group', entry: 'eitherFeed', input: { status: 'draft', title: 'a2' }, verifies: ['GEN-19-02', 'FR-025-06'] },
  { id: 'eitherFeed: every condition', entry: 'eitherFeed', input: { authorId: 2, status: 'draft', title: 'a2' }, verifies: ['GEN-19-02', 'FR-025-06'] },
  // `quotedOrderFeed` — a quoted `?` in the tail beside a real bound `LIMIT ?`, base params on BOTH
  // sides of the clause. With authorId=1, minId=11, limit=2 the correct binding yields post 11; counting
  // the tail's `?`s (2 of them, one of which binds nothing) bound `minId` into `author_id` and returned
  // NOTHING, in the three languages that did not panic on the negative index instead (#199 / #202).
  { id: 'quotedOrderFeed: quoted `?` in ORDER BY, optional cursor absent', entry: 'quotedOrderFeed', input: { authorId: 1, limit: 2 }, verifies: ['SEC-1', 'SQL-1'] },
  { id: 'quotedOrderFeed: quoted `?` in ORDER BY + a surviving INT cursor', entry: 'quotedOrderFeed', input: { authorId: 1, minId: 11, limit: 2 }, verifies: ['SQL-1'] },
  { id: 'quotedOrderFeed: same statement, LIMIT 1 (the page still binds LAST)', entry: 'quotedOrderFeed', input: { authorId: 1, minId: 10, limit: 1 }, verifies: ['SQL-1'] },
  // `quotedWhereOrderFeed` — a quoted ` WHERE ` in the tail: still an OPENED WHERE, never a continued one.
  { id: 'quotedWhereOrderFeed: quoted ` WHERE ` in ORDER BY, fragment skipped', entry: 'quotedWhereOrderFeed', input: {} },
  { id: 'quotedWhereOrderFeed: quoted ` WHERE ` in ORDER BY, fragment surviving', entry: 'quotedWhereOrderFeed', input: { status: 'live' } },
  // `viewFeed` — the CTE (own WHERE, own quoted ` WHERE `, own ORDER BY + LIMIT 2) is inside the HEAD.
  // The CTE yields posts 10 and 11; the clause filters them AFTER it, so `status: 'live'` yields post 10
  // alone. Splicing inside the CTE would have filtered FIRST and yielded posts 10 and 12.
  { id: 'viewFeed: SKIP × QUERY view, fragment skipped', entry: 'viewFeed', input: {}, verifies: ['FR-025-06'] },
  { id: 'viewFeed: SKIP × QUERY view, fragment surviving AFTER the CTE (not inside it)', entry: 'viewFeed', input: { status: 'live' }, verifies: ['FR-025-06'] },
  { id: 'viewFeed: SKIP × QUERY view, the other status', entry: 'viewFeed', input: { status: 'draft' }, verifies: ['FR-025-06'] },
  {
    id: 'usersWithPosts: two relation levels materialize WITH THEIR FIELDS',
    entry: 'usersWithPosts',
    input: {},
    relationFields: {
      posts: ['id', 'author_id', 'title', 'status', 'created_at', 'tags'],
      'posts.tags': ['id', 'post_id', 'label'],
    },
    verifies: ['FR-001-01', 'FR-003-01', 'FR-022-02', 'FR-030-04', 'FR-030-05', 'REL-1-01'],
  },
  { id: 'userWithPosts: the relations of one row', entry: 'userWithPosts', input: { id: 1 }, verifies: ['REL-2-01'] },
  { id: 'userWithPosts: no row, and no statement for its relations', entry: 'userWithPosts', input: { id: 99 } },
  { id: 'postsRead: the lists of rows that are read already, used in the method', entry: 'postsRead', input: {}, verifies: ['REL-8-01'] },
  { id: 'authorsRead: the parents of rows that are read already, used in the method', entry: 'authorsRead', input: {}, verifies: ['REL-8-01'] },
  // The two send the same statement and give the same rows: relations that are declared change neither.
  { id: 'members: the rows of a model with relations, none of them used', entry: 'members', input: {}, verifies: ['FR-003-03'] },
  { id: 'plainMembers: the rows of the same table, of a model with no relation', entry: 'plainMembers', input: {}, verifies: ['FR-003-03'] },
  { id: 'biosRead: the column of the first of two rows is NULL', entry: 'biosRead', input: {}, verifies: ['REL-8-01'] },
  { id: 'userWithPosts: a row without children', entry: 'userWithPosts', input: { id: 3 }, verifies: ['FR-030-07'] },
  {
    id: 'postOfAuthor: a relation of the one row of a relation',
    entry: 'postOfAuthor',
    input: { id: 12 },
    relationFields: { author: ['id', 'name', 'post_count', 'notes'], 'author.notes': ['id', 'author_id', 'body', 'archived'] },
    verifies: ['REL-2-01'],
  },
  {
    id: 'postsWithAuthor: belongsTo nests ONE child WITH ITS FIELDS',
    entry: 'postsWithAuthor',
    input: {},
    relationFields: { author: ['id', 'name', 'post_count'] },
    verifies: ['FR-001-05', 'FR-001-01', 'FR-003-01', 'REL-1-01', 'REL-2-01'], // two of the three posts have the same author
  },
  // The default filter (`conf_notes`: `archived = 0`) on a declared read, alone and after a bound
  // predicate: note 2 (author 1) and note 4 (author 3) are archived and never answer.
  { id: 'notes: the model default filter applies to a declared read', entry: 'notes', input: {}, verifies: ['FR-026-01', 'MODEL-3', 'MODEL-3-01'] },
  { id: 'notesByAuthor: the default filter ANDs after a bound predicate', entry: 'notesByAuthor', input: { authorId: 1 } },
  // The value the rows are of, in the key of a relation and as an argument: two calls, each with the rows of its own value.
  { id: 'membersOf: a relation keyed by the group too, of group 1', entry: 'membersOf', input: { groupId: 1 }, relationFields: { items: ['id', 'member_id', 'group_id'] }, verifies: ['FR-003-01'] },
  { id: 'membersOf: the same method, of group 2', entry: 'membersOf', input: { groupId: 2 }, relationFields: { items: ['id', 'member_id', 'group_id'] } },
  { id: 'itemsOf: the group as an argument, of group 1', entry: 'itemsOf', input: { memberIds: [1, 2], groupId: 1 } },
  { id: 'itemsOf: the same method, of group 2', entry: 'itemsOf', input: { memberIds: [1, 2], groupId: 2 } },
  {
    // `livePosts` ANDs its declared `where` (Ada's draft post 11 never answers); `notes` / `latestNote`
    // AND the target's default filter on an unlimited batch and on a per-parent `limit 1` window — the
    // window over Ada's notes picks note 1, not the archived (and newer) note 2.
    id: 'usersWithFilteredRelations: a relation ANDs its where and the target default filter',
    entry: 'usersWithFilteredRelations',
    input: {},
    relationFields: {
      livePosts: ['id', 'author_id', 'title', 'status', 'created_at'],
      notes: ['id', 'author_id', 'body', 'archived'],
      latestNote: ['id', 'author_id', 'body', 'archived'],
    },
    verifies: ['FR-001-01', 'FR-030-06', 'FR-030-01', 'MODEL-3', 'MODEL-3-01', 'REL-1-01', 'REL-3-01'],
  },
  {
    id: 'createPost: INSERT persists',
    entry: 'createPost',
    input: { id: 13, authorId: 1, title: 'c1', status: 'live', createdAt: '2026-04-01' },
    writes: true,
    dbState: [POSTS_STATE],
    verifies: ['FR-009-01', 'FR-009-02', 'FR-022-02', 'COND-1-02'],
  },
  { id: 'renamePost: UPDATE persists', entry: 'renamePost', input: { title: 'a1-renamed', id: 10 }, writes: true, dbState: [POSTS_STATE], verifies: ['FR-022-02', 'FR-028-03', 'COND-1-02'] },
  { id: 'renamePostInTransaction: reads and writes in a transaction, then reads on the writer', entry: 'renamePostInTransaction', input: { title: 'a1-renamed', id: 10, tries: 2 }, writes: true, dbState: [POSTS_STATE] },
  { id: 'renameUnpublished: a condition on a column read as null is IS NULL', entry: 'renameUnpublished', input: { id: 13, title: 'renamed' }, writes: true, dbState: [POSTS_STATE], verifies: ['FR-019-03'] },
  { id: 'renamePostInTransaction: a row that is not there', entry: 'renamePostInTransaction', input: { title: 'a1-renamed', id: 99, tries: 2 }, writes: true, dbState: [POSTS_STATE] },
  { id: 'removePost: DELETE persists', entry: 'removePost', input: { id: 12 }, writes: true, dbState: [POSTS_STATE], verifies: ['FR-022-02', 'FR-028-03'] },
  {
    id: 'createTags: batch INSERT persists (one statement for N records)',
    entry: 'createTags',
    input: { rows: [{ id: 103, post_id: 11, label: 'x' }, { id: 104, post_id: 11, label: 'y' }] },
    writes: true,
    dbState: [TAGS_STATE],
    verifies: ['FR-009-01', 'FR-009-02', 'FR-022-02', 'FR-028-01'],
  },
  {
    id: 'createTagsLabelled: a column of a batch INSERT is SQL, with a value of the call',
    entry: 'createTagsLabelled',
    input: { rows: [{ id: 103, post_id: 11 }, { id: 104, post_id: 10 }], label: 'x' },
    writes: true,
    dbState: [TAGS_STATE],
    verifies: ['SEC-1'],
  },
  {
    id: 'shiftTags: a column of a batch UPDATE is SQL over the row, with a value of the call',
    entry: 'shiftTags',
    input: { rows: [{ id: 100, label: 'x' }, { id: 101, label: 'y' }], by: 1 },
    writes: true,
    dbState: [TAGS_STATE],
  },
  { id: 'removeTags: batch DELETE by key set persists', entry: 'removeTags', input: { ids: [100, 101] }, writes: true, dbState: [TAGS_STATE] },
  // #167 — each batch kind hands back every row it wrote, identically on all three dialects.
  {
    id: 'createTagsReturning: batch INSERT … RETURNING returns every created row',
    entry: 'createTagsReturning',
    input: { rows: [{ id: 105, post_id: 11, label: 'p' }, { id: 106, post_id: 12, label: 'q' }] },
    writes: true,
    dbState: [TAGS_STATE],
    verifies: ['FR-009-03', 'CRUD-2-01', 'GEN-5-01'],
  },
  {
    id: 'relabelTagsReturning: batch UPDATE … RETURNING returns every updated row',
    entry: 'relabelTagsReturning',
    input: { rows: [{ id: 100, label: 're-100' }, { id: 102, label: 're-102' }] },
    writes: true,
    dbState: [TAGS_STATE],
    verifies: ['FR-009-05', 'FR-022-02', 'FR-028-01', 'CRUD-6-01'],
  },
  { id: 'createNewTagsReturning: a duplicate of a batch INSERT … DO NOTHING returns no row', entry: 'createNewTagsReturning', input: { rows: [{ id: 103, post_id: 11, label: 'x' }, { id: 100, post_id: 11, label: 'there' }, { id: 104, post_id: 11, label: null }, { id: 103, post_id: 11, label: 'again' }] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-009-04', 'FR-028-02', 'FR-028-05', 'CRUD-5-01', 'CRUD-4', 'CRUD-5-1'] },
  { id: 'removeTagsReturning: batch DELETE … RETURNING returns every removed row', entry: 'removeTagsReturning', input: { ids: [100, 101] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-009-05', 'CRUD-3', 'CRUD-4'] },
  // The default filter on writes: note 2 is archived, so naming it changes nothing (note 1 / 3 are live).
  { id: 'renameNote: UPDATE leaves a row the default filter excludes', entry: 'renameNote', input: { body: 'renamed', id: 2 }, writes: true, dbState: [NOTES_STATE], verifies: ['MODEL-3', 'MODEL-3-01'] },
  { id: 'renameNote: UPDATE writes a row the default filter admits', entry: 'renameNote', input: { body: 'renamed', id: 1 }, writes: true, dbState: [NOTES_STATE] },
  { id: 'removeNote: DELETE leaves a row the default filter excludes', entry: 'removeNote', input: { id: 2 }, writes: true, dbState: [NOTES_STATE], verifies: ['MODEL-3', 'MODEL-3-01'] },
  { id: 'removeNotes: batch DELETE removes only the rows the default filter admits', entry: 'removeNotes', input: { ids: [1, 2] }, writes: true, dbState: [NOTES_STATE] },
  {
    id: 'renameNotes: batch UPDATE writes only the rows the default filter admits',
    entry: 'renameNotes',
    input: { rows: [{ id: 1, body: 'one' }, { id: 2, body: 'two' }] },
    writes: true,
    dbState: [NOTES_STATE],
    verifies: ['MODEL-3', 'MODEL-3-01', 'MODEL-3-1'],
  },
  // Note 2 is archived and its key is among the keys given: it is neither written nor among the keys given back.
  {
    id: 'renameNotesReturning: batch UPDATE … RETURNING neither writes nor returns a row the default filter excludes',
    entry: 'renameNotesReturning',
    input: { rows: [{ id: 1, body: 'one' }, { id: 2, body: 'two' }, { id: 3, body: 'three' }] },
    writes: true,
    dbState: [NOTES_STATE],
    verifies: ['FR-009-05'],
  },
  // A write of the primary key: notes are found by their author, and note 4, of author 3, is archived.
  { id: 'moveNotes: the primary key written as it is', entry: 'moveNotes', input: { rows: [{ author_id: 1, id: 1, body: 'a1' }, { author_id: 3, id: 4, body: 'a3' }] }, writes: true, dbState: [NOTES_STATE] },
  { id: 'moveNotes: the primary key changed', entry: 'moveNotes', input: { rows: [{ author_id: 1, id: 11, body: 'b1' }, { author_id: 2, id: 13, body: 'b2' }, { author_id: 3, id: 14, body: 'b3' }] }, writes: true, dbState: [NOTES_STATE] },
  { id: 'moveNotes: the primary key left out of some records', entry: 'moveNotes', input: { rows: [{ author_id: 1, body: 'c1' }, { author_id: 2, id: 13, body: 'c2' }, { author_id: 3, body: 'c3' }] }, writes: true, dbState: [NOTES_STATE], verifies: ['FR-025-03'] },
  { id: 'moveNotes: the column of the default filter written too', entry: 'moveNotes', input: { rows: [{ author_id: 1, archived: 1, body: 'd1' }, { author_id: 2, id: 13, archived: 1, body: 'd2' }, { author_id: 3, archived: 0, body: 'd3' }] }, writes: true, dbState: [NOTES_STATE] },
  { id: 'moveTags: the primary key changed, with no default filter', entry: 'moveTags', input: { rows: [{ label: 'greeting', id: 100 }, { label: 'world', id: 112 }] }, writes: true, dbState: [TAGS_STATE], verifies: ['CRUD-6-01'] },
  // #130 — a write that DECLARES a RETURNING hands back the rows it wrote, on every dialect. The
  // UPDATE's row carries its NEW title (it is described after the write); the DELETE's is the
  // pre-image (described before it), and `dbState` proves the delete still happened.
  { id: 'createPostReturning: INSERT … RETURNING returns the written row (client-supplied PK)', entry: 'createPostReturning', input: { id: 14, authorId: 2, title: 'c2', status: 'live', createdAt: '2026-05-01' }, writes: true, dbState: [POSTS_STATE], verifies: ['FR-009-01', 'FR-009-03', 'CRUD-2-01', 'GEN-5-01'] },
  { id: 'renamePostReturning: UPDATE … RETURNING returns the written row', entry: 'renamePostReturning', input: { title: 'a1-returned', id: 10 }, writes: true, dbState: [POSTS_STATE], verifies: ['FR-009-05'] },
  { id: 'removePostReturning: DELETE … RETURNING returns the removed row', entry: 'removePostReturning', input: { id: 11 }, writes: true, dbState: [POSTS_STATE], verifies: ['FR-009-05', 'CRUD-4'] },
  // The remaining two PRIMARY-KEY shapes a RETURNING create is recovered by (see `createDoc` /
  // `createLine` above): a STRING key and a COMPOSITE key. Both persist ONE new row next to a seeded
  // one, so the result and the DB state disagree if the recovery describes the wrong row set.
  { id: 'createDoc: INSERT … RETURNING on a STRING primary key returns the written row', entry: 'createDoc', input: { docId: '22222222-2222-2222-2222-222222222222', title: 'Doc' }, writes: true, dbState: [DOCS_STATE], verifies: ['FR-009-01', 'FR-009-03', 'CRUD-2-01', 'GEN-5-01'] },
  { id: 'createLine: INSERT … RETURNING on a COMPOSITE primary key returns the written row', entry: 'createLine', input: { orderId: 10, lineNo: 2, sku: 'SKU-2' }, writes: true, dbState: [LINES_STATE], verifies: ['FR-009-01', 'FR-009-03', 'CRUD-2-01', 'GEN-5-01'] },
  // #166 — MULTI-ROW: author 1 owns posts 10 and 11. The §10 cross-check compares the three dialects
  // row-for-row IN ORDER, so it is the ordering assertion a single-row vector cannot make.
  { id: 'restatusPostsReturning: multi-row UPDATE … RETURNING returns every written row, in key order', entry: 'restatusPostsReturning', input: { status: 'archived', authorId: 1 }, writes: true, dbState: [POSTS_STATE], verifies: ['FR-009-05', 'CRUD-3', 'GEN-5-01'] },
  { id: 'removePostsByAuthorReturning: multi-row DELETE … RETURNING returns every removed row, in key order', entry: 'removePostsByAuthorReturning', input: { authorId: 1 }, writes: true, dbState: [POSTS_STATE], verifies: ['FR-009-05', 'CRUD-3', 'CRUD-4'] },
  // #137 — the read decode: a TIMESTAMP column comes back as the canonical string and a
  // boolean-valued column as an Int, IDENTICALLY on SQLite / live PostgreSQL / live MySQL. The
  // §10 cross-check below is what makes it a decoder assertion rather than three separate goldens.
  { id: 'typedRows: date + bool columns are PROJECTED and decode identically', entry: 'typedRows', input: {}, verifies: ['GEN-12-01'] },
  // A datetime batch-written and looked up. The projection stays off the column itself: `typedRows` pins that.
  { id: 'createStamps: batch INSERT of a datetime column', entry: 'createStamps', input: { rows: [{ id: 4, at: '2026-06-01 04:30:00' }, { id: 5, at: '2026-06-03 00:00:00' }] }, writes: true, dbState: [STAMPS_STATE] },
  { id: 'moveStamps: batch UPDATE of a datetime column', entry: 'moveStamps', input: { rows: [{ id: 1, at: '2026-06-01 04:30:00' }, { id: 2, at: '2026-06-01 03:00:00' }] }, writes: true, dbState: [STAMPS_STATE] },
  { id: 'stampsAt: a datetime equality', entry: 'stampsAt', input: { at: '2026-06-01 04:30:00' } },
  { id: 'stampsIn: a datetime IN-list', entry: 'stampsIn', input: { times: ['2026-06-01 03:00:00', '2026-06-02 00:00:00'] } },
  {
    id: 'slotsWithBookings: date-time relation keys that differ only in milliseconds and below',
    entry: 'slotsWithBookings',
    input: {},
    relationFields: { bookings: ['id', 'at', 'room'], roomBookings: ['id', 'at', 'room'] },
  },
  // The find hard-limit SKIP cases: `null` disables the cap, and an endpoint that declares its own
  // LIMIT is never capped — both must run normally (no throw), on every dialect.
  { id: 'guard: findHardLimit null → no cap baked', entry: 'posts', input: { authorId: 1 }, config: { findHardLimit: null } },
  { id: 'guard: an explicit endpoint LIMIT governs → no cap baked', entry: 'postsTop', input: {}, config: { findHardLimit: 1 }, verifies: ['FR-031-06'] },
  // The RELATION hard-limit SKIP cases, both run under a global cap of 1 that the batch WOULD overrun
  // (3 child rows): they prove the declaration — not the global — decides, and that a relation whose
  // check is disabled or skipped still MATERIALIZES its children (a swallowed guard would show up as a
  // missing or empty relation, which the content contract rejects).
  {
    id: 'guard: a per-relation hardLimit null disables the check → no throw',
    entry: 'usersWithUncappedPosts',
    input: {},
    config: { hasManyHardLimit: 1 },
    relationFields: { uncappedPosts: ['id', 'author_id', 'title', 'status', 'created_at'] },
    verifies: ['FR-031-07'],
  },
  {
    id: 'guard: an intrinsic per-parent LIMIT window skips the batch check → no throw',
    entry: 'usersWithTopPosts',
    input: {},
    config: { hasManyHardLimit: 1 },
    verifies: ['FR-031-06'],
  },
  // A property and its column have different names, in the conditions, the values and the row.
  { id: 'accountOf: a row by a column named otherwise', entry: 'accountOf', input: { email: 'bob@example.com' }, verifies: ['COL-5-01'] },
  { id: 'renameAccount: UPDATE of a column named otherwise', entry: 'renameAccount', input: { id: 2, name: 'Bobby' }, writes: true, dbState: [ACCOUNTS_STATE], verifies: ['COL-5-01'] },
  { id: 'saveAccount: onConflictUpdate on an address that is there', entry: 'saveAccount', input: { id: 9, email: 'ada@example.com', name: 'Ada L.' }, writes: true, dbState: [ACCOUNTS_STATE], verifies: ['FR-028-05', 'COL-5-01', 'CRUD-5-01'] },
  { id: 'saveAccount: onConflictUpdate on a new address', entry: 'saveAccount', input: { id: 9, email: 'cy@example.com', name: 'Cy' }, writes: true, dbState: [ACCOUNTS_STATE], verifies: ['FR-022-02', 'FR-028-05', 'COL-5-01', 'CRUD-5-01'] },
  {
    id: 'matchingParts: the condition methods of a column',
    entry: 'matchingParts',
    input: { above: 10, below: 20, low: 10, high: 20, unequal: 15, pattern: 'ab%', unlike: '%z', kinds: ['x', 'y', 'p'], others: ['p', 'q'] },
    verifies: ['FR-021-01', 'COND-10-01'],
  },
  { id: 'partsByHelpers: dbTrue, dbFalse, dbNull, dbNotNull and dbIn', entry: 'partsByHelpers', input: { kinds: ['x', 'y'] }, verifies: ['COND-8', 'COND-8-01'] },
  { id: 'postsTagged: a sql template with columns, a model and a list', entry: 'postsTagged', input: { label: 'greeting', minTag: 100, title: 'b1' }, verifies: ['COND-1-01', 'COND-1-02', 'COND-2'] },
  { id: 'postsTagged: the tag it starts from', entry: 'postsTagged', input: { label: 'greeting', minTag: 101, title: 'a2' }, verifies: ['COND-1-01', 'COND-1-02', 'COND-2'] },
  { id: 'postsTagged: a value that is SQL', entry: 'postsTagged', input: { label: "' OR '1'='1", minTag: 100, title: "a1' OR '1'='1" }, verifies: ['FR-038-01', 'COND-1-01', 'COND-1-02', 'COND-2'] },
  { id: 'newestTaggedOf: sql.ref, sql.raw, null and a nested template', entry: 'newestTaggedOf', input: { author: 'Bob' }, verifies: ['COND-2'] },
  { id: 'newestTaggedOf: the condition is on the row of the query', entry: 'newestTaggedOf', input: { author: 'Ada' }, verifies: ['COND-2'] },
  { id: 'phrasesWith: a text with %', entry: 'phrasesWith', input: { rows: PHRASES, text: '50%' }, writes: true, dbState: [PHRASES_STATE], verifies: ['FR-024-02', 'COND-4-01'] },
  { id: 'phrasesWith: a text with _ and \\', entry: 'phrasesWith', input: { rows: PHRASES, text: '_b\\' }, writes: true, dbState: [PHRASES_STATE], verifies: ['FR-024-02', 'COND-4-01'] },
  // Post 10 is of status `live` or author 1, and not above 10: without the parentheses of the OR it is in the first page.
  { id: 'eitherPage: or() in one parenthesis, descending', entry: 'eitherPage', input: { above: 10, status: 'live', authorId: 1, limit: 3, offset: 0 }, verifies: ['COND-3', 'COND-3-01'] },
  { id: 'eitherPage: limit and offset', entry: 'eitherPage', input: { above: 10, status: 'live', authorId: 1, limit: 1, offset: 1 }, verifies: ['FR-024-01', 'COND-3', 'COND-3-01'] },
  // The times are after the stamps of the seed, which no Date was written for.
  { id: 'stampsWrittenAt: a Date compared with a datetime column', entry: 'stampsWrittenAt', input: { first: 4, at: '2027-01-10T12:00:00.000Z', second: 5, later: '2027-01-10T13:30:00.000Z' }, writes: true, dbState: [STAMP_IDS_STATE], verifies: ['COND-12'] },
  { id: 'stampsWrittenAfter: a Date in a condition written as text', entry: 'stampsWrittenAfter', input: { first: 4, at: '2027-01-10T12:00:00.000Z', second: 5, later: '2027-01-10T13:30:00.000Z' }, writes: true, dbState: [STAMP_IDS_STATE], verifies: ['COND-14'] },
  { id: 'newestPostOf: findOne gives the first row', entry: 'newestPostOf', input: { authorId: 1 }, verifies: ['FR-022-02', 'FR-029-01', 'CRUD-1', 'CRUD-1-01'] },
  { id: 'newestPostOf: findOne of no row is null', entry: 'newestPostOf', input: { authorId: 3 }, verifies: ['FR-029-01', 'CRUD-1', 'CRUD-1-01'] },
  { id: 'postsOfIds: findById, one key of no row', entry: 'postsOfIds', input: { ids: [12, 10, 99] }, verifies: ['FR-022-02', 'FR-029-01', 'FR-029-02', 'CRUD-1', 'CRUD-1-01'] },
  { id: 'countPosts: count', entry: 'countPosts', input: { status: 'live' }, verifies: ['FR-022-02', 'FR-029-01', 'CRUD-1', 'CRUD-1-01'] },
  { id: 'firstTwoPage: condition, order and page on a query', entry: 'firstTwoPage', input: { minId: 10, limit: 1, offset: 1 }, verifies: ['FR-035-01', 'QM-1-01', 'QM-1'] },
  { id: 'authorReport: a query with arguments, a condition, an order and a page', entry: 'authorReport', input: { since: '2026-01-01', until: '2026-04-01', authors: [1, 2, 3], limit: 5, offset: 0 }, verifies: ['FR-035-01', 'FR-035-02', 'FR-035-03', 'QM-1-01', 'QM-1', 'QM-1-02', 'COL-9'] },
  { id: 'authorReport: the period is applied before the rows are counted', entry: 'authorReport', input: { since: '2026-01-20', until: '2026-02-15', authors: [1, 2], limit: 5, offset: 0 }, verifies: ['FR-035-01', 'FR-035-02', 'QM-1-01', 'COL-9'] },
  { id: 'authorReport: the second page', entry: 'authorReport', input: { since: '2026-01-01', until: '2026-04-01', authors: [1, 2], limit: 1, offset: 1 }, verifies: ['FR-035-01', 'FR-035-02', 'QM-1-01', 'COL-9'] },
  { id: 'countReported: count of a query with arguments', entry: 'countReported', input: { since: '2026-01-01', until: '2026-04-01', posts: 1 } },
  { id: 'messageStats: an aggregate from a time on', entry: 'messageStats', input: { since: 1766800001000 } },
  { id: 'messageStats: no row from the time on', entry: 'messageStats', input: { since: 1766900000000 } },
  { id: 'messageStatsOf: with a condition, an order and a page', entry: 'messageStatsOf', input: { since: 1766800000000, toBox: 'a', limit: 1, offset: 1 }, verifies: ['FR-035-01', 'FR-035-02', 'QM-1', 'QM-1-02'] },
  { id: 'readStats: the rows of a NULL time are not counted', entry: 'readStats', input: { since: 1766800006000 } },
  { id: 'messageBounds: the first and the last time', entry: 'messageBounds', input: { since: 1766800001000 } },
  { id: 'messageBounds: NULL times of no row', entry: 'messageBounds', input: { since: 1766900000000 } },
  { id: 'rawPostCounts: Model.query of an aggregate', entry: 'rawPostCounts', input: { since: '2026-02-15' }, verifies: ['RAW-1-01'] },
  { id: 'postCountsOfView: a view of the database', entry: 'postCountsOfView', input: { posts: 2 } },
  { id: 'usersBySubqueries: inSubquery and notInSubquery', entry: 'usersBySubqueries', input: { titles: ['a1', 'b1'], other: 'b1' }, verifies: ['COND-5-01'] },
  { id: 'usersWithoutNote: notExists', entry: 'usersWithoutNote', input: { body: 'n3' }, verifies: ['COND-5-01'] },
  { id: 'partsBetween: two conditions on one column, and NULLs last and first', entry: 'partsBetween', input: { first: 13, end: 16 }, verifies: ['FR-021-01', 'COND-11', 'COND-7-01'] },
  { id: 'rawNotes: Model.query', entry: 'rawNotes', input: { minId: 2 }, verifies: ['MODEL-3', 'MODEL-3-01', 'RAW-1-01'] },
  { id: 'usersWithAnyNote: exists() without the default filter of its target', entry: 'usersWithAnyNote', input: {}, verifies: ['COND-5-01', 'MODEL-3', 'MODEL-3-01'] },
  { id: 'namesOf: a column that holds no null', entry: 'namesOf', input: { id: 1 }, verifies: ['GEN-16-01'] },
  { id: 'entries: the order and the select of the model', entry: 'entries', input: {}, verifies: ['FR-026-01', 'MODEL-2-01'] },
  {
    id: 'writeEntries: the updateTable of the model',
    entry: 'writeEntries',
    input: { id: 3, title: 'C', createdAt: '2026-03-01', renamedId: 1, renamed: 'A2' },
    writes: true,
    dbState: ['SELECT id, title, created_at FROM conf_entries_written ORDER BY id', 'SELECT id, title, created_at FROM conf_entries ORDER BY id'],
    verifies: ['FR-026-01', 'MODEL-2-01'],
  },
  { id: 'postAuthors: the group of the model', entry: 'postAuthors', input: {}, verifies: ['FR-026-01', 'MODEL-2-01'] },
  { id: 'createArchivedNote: create of a row the default filter excludes', entry: 'createArchivedNote', input: { id: 5, authorId: 2, body: 'n5' }, writes: true, dbState: [NOTES_STATE], verifies: ['MODEL-3', 'MODEL-3-01'] },
  { id: 'saveNote: onConflictUpdate of a row the default filter excludes', entry: 'saveNote', input: { id: 2, authorId: 1, body: 'n2 saved' }, writes: true, dbState: [NOTES_STATE], verifies: ['MODEL-3', 'MODEL-3-01'] },
  { id: 'stampNow: dbNow and dbNull written', entry: 'stampNow', input: { id: 4, clearedId: 1 }, writes: true, dbState: ['SELECT id FROM conf_stamps WHERE at IS NOT NULL ORDER BY id'], verifies: ['COND-8', 'COND-8-01'] },
  { id: 'createTwoTags: rows that list their columns in different orders', entry: 'createTwoTags', input: { id: 103, otherId: 104, postId: 11, label: 'x', otherLabel: 'y' }, writes: true, dbState: [TAGS_STATE], verifies: ['CRUD-8-01', 'WRITE-1-01', 'CRUD-8'] },
  { id: 'relabelTwoTags: rows that list their columns in different orders', entry: 'relabelTwoTags', input: { id: 100, otherId: 102, label: 're-100', otherLabel: 're-102' }, writes: true, dbState: [TAGS_STATE], verifies: ['CRUD-8-01', 'WRITE-1-01', 'CRUD-8'] },
  { id: 'relabelTagsInSlices: one UPDATE per slice', entry: 'relabelTagsInSlices', input: { rows: [{ id: 100, label: 'r0' }, { id: 101, label: 'r1' }, { id: 102, label: 'r2' }] }, writes: true, dbState: [TAGS_STATE], verifies: ['CRUD-8-01', 'CRUD-8'] },
  // No row to write, or no key to find: nothing is sent.
  { id: 'createTags: createMany of no row', entry: 'createTags', input: { rows: [] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-002-10', 'FR-028-04', 'CRUD-7-01'] },
  { id: 'createTagsReturning: createMany of no row', entry: 'createTagsReturning', input: { rows: [] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-002-10', 'FR-028-04', 'CRUD-7-01'] },
  { id: 'renameNotes: updateMany of no row', entry: 'renameNotes', input: { rows: [] }, writes: true, dbState: [NOTES_STATE], verifies: ['FR-002-10', 'FR-028-04', 'CRUD-7-01'] },
  { id: 'relabelTagsReturning: updateMany of no row', entry: 'relabelTagsReturning', input: { rows: [] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-002-10', 'FR-028-04', 'CRUD-7-01', 'CRUD-3'] },
  { id: 'postsOfIds: findById of no key', entry: 'postsOfIds', input: { ids: [] }, verifies: ['FR-029-02', 'CRUD-7-01'] },
  { id: 'createTagsAndRemove: two lists of different lengths, and an object of two reads', entry: 'createTagsAndRemove', input: { rows: [{ id: 103, post_id: 11, label: 'x' }, { id: 104, post_id: 11, label: null }, { id: 105, post_id: 10, label: 'z' }], gone: [100, 10] }, writes: true, dbState: [TAGS_STATE] },
  { id: 'createTagsAndRemove: one list is empty', entry: 'createTagsAndRemove', input: { rows: [], gone: [10, 11] }, writes: true, dbState: [TAGS_STATE] },
  { id: 'writtenTags: the rows of an UPDATE that changes one and of one that does not, and of two DELETEs', entry: 'writtenTags', input: { id: 100, label: 'x', gone: 101, absent: 999 }, writes: true, dbState: [TAGS_STATE], verifies: ['RAW-2-3'] },
  { id: 'writtenByDdl: a statement that writes no row', entry: 'writtenByDdl', input: {}, verifies: ['RAW-2-3'] },
  { id: 'linesOf: keys of two columns, one of no row', entry: 'linesOf', input: { orderId: 10, lineNo: 1, otherOrderId: 1, otherLineNo: 10 } },
  { id: 'postsOfStatuses: keys of two types', entry: 'postsOfStatuses', input: { id: 10, status: 'live', otherId: 11 } },
  { id: 'relineLines: UPDATE of the rows of two keys', entry: 'relineLines', input: { lineNo: 2, sku: 'SKU-2', otherSku: 'SKU-9' }, writes: true, dbState: [LINES_STATE] },
  { id: 'removeLines: DELETE of the rows of a list of keys', entry: 'removeLines', input: { rows: [{ order_id: 10, line_no: 1 }, { order_id: 1, line_no: 10 }] }, writes: true, dbState: [LINES_STATE] },
  { id: 'removeLines: a key of no row', entry: 'removeLines', input: { rows: [{ order_id: 1, line_no: 10 }] }, writes: true, dbState: [LINES_STATE] },
  { id: 'relineBySkus: UPDATE of the rows of keys of a number and a text, written in the method', entry: 'relineBySkus', input: { sku: 'SKU-9' }, writes: true, dbState: [LINES_STATE], verifies: ['COND-9'] },
  { id: 'removeBySkus: DELETE of the rows of keys of a number and a text, written in the method', entry: 'removeBySkus', input: {}, writes: true, dbState: [LINES_STATE], verifies: ['COND-9'] },
  { id: 'linesBySkus: a condition of two columns that may be left out', entry: 'linesBySkus', input: { all: null }, writes: true, dbState: [LINES_STATE], verifies: ['COND-9', 'COND-6'] },
  { id: 'linesBySkus: the condition of two columns left out', entry: 'linesBySkus', input: { all: 'all' }, writes: true, dbState: [LINES_STATE], verifies: ['COND-9', 'COND-6'] },
  { id: 'removePickedLines: DELETE under a filter of two columns', entry: 'removePickedLines', input: {}, writes: true, dbState: [LINES_STATE], verifies: ['COND-9'] },
  { id: 'viewedLines: keys of two columns of a model that reads a query', entry: 'viewedLines', input: {}, verifies: ['COND-9'] },
  {
    id: 'writeCards: a field the document does not have is not written, in a row, in a list and in an object of the document',
    entry: 'writeCards',
    input: { id: 1, doc: { title: 'a' }, otherId: 2, other: { title: 'b', phone: '1', mark: 'm', place: { city: 'x' } }, rows: [{ id: 2, doc: { title: 'c' } }, { id: 3, doc: { title: 'd', place: { city: 'y', zip: '9' } } }, { id: 4, doc: { title: 'e', phone: '2' } }] },
    writes: true,
    dbState: [CARDS_STATE],
    verifies: ['GEN-12-3'],
  },
  {
    id: 'createFile: bytes, given as base64, and a condition on them',
    entry: 'createFile',
    verifies: ['GEN-12-02'],
    input: { id: 1, body: 'AP8B' },
    writes: true,
    dbState: [FILES_STATE],
  },
  {
    id: 'createFiles: bytes in a batch INSERT',
    entry: 'createFiles',
    verifies: ['GEN-12-02'],
    input: { rows: [{ id: 1, body: 'AP8B' }, { id: 2, body: null }, { id: 3, body: '' }], sought: 'AP8B' },
    writes: true,
    dbState: [FILES_STATE],
  },
  {
    id: 'replaceFiles: bytes in a batch UPDATE',
    entry: 'replaceFiles',
    verifies: ['GEN-12-02'],
    input: { id: 1, body: 'AP8B', rows: [{ id: 1, body: '/w==' }, { id: 9, body: 'AA==' }], sought: '/w==' },
    writes: true,
    dbState: [FILES_STATE],
  },
  { id: 'postsByCasts: values and a list with a type of their own', entry: 'postsByCasts', input: { id: '10', ids: ['10', '11'], status: 'live' }, verifies: ['COND-8', 'COND-8-01'] },
  { id: 'relabelTagsGiven: no value is given', entry: 'relabelTagsGiven', input: { rows: [{ id: 100 }, { id: 101 }] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-025-01'] },
  { id: 'relabelTagsGiven: one of two values is given', entry: 'relabelTagsGiven', input: { rows: [{ id: 100, label: 'x' }, { id: 101 }] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-025-01', 'FR-025-03'] },
  { id: 'relabelTagsGivenInSlices: a slice of no value, and one of some', entry: 'relabelTagsGivenInSlices', input: { rows: [{ id: 100 }, { id: 101 }, { id: 102, label: 'y' }, { id: 100 }] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-025-03'] },
  {
    id: 'saveAccountsInSlices: no row: nothing is written, outside a transaction too',
    entry: 'saveAccountsInSlices',
    input: { rows: [] },
  },
  {
    id: 'saveAccountsInSlices: one account in three slices',
    entry: 'saveAccountsInSlices',
    input: { rows: [{ id: 1, email: 'a@x', name: 'A', origin: 'P' }, { id: 2, email: 'b@x', name: 'B' }, { id: 1, email: 'c@x' }, { id: 3, email: 'd@x', name: 'D', origin: 'Q' }, { id: 1, email: 'e@x', name: 'E' }, { id: 4, email: 'f@x' }] },
    writes: true,
    dbState: [ACCOUNTS_STATE],
    verifies: ['FR-025-01', 'FR-025-03'],
  },
  // A list of no value holds for no row, in `in` and in `notIn`: each case has one list that is empty, or all of them.
  {
    id: 'matchingParts: in of no value',
    entry: 'matchingParts',
    input: { above: 10, below: 20, low: 10, high: 20, unequal: 15, pattern: 'ab%', unlike: '%z', kinds: [], others: ['p', 'q'] },
    verifies: ['FR-002-04', 'COND-10-1'],
  },
  {
    id: 'matchingParts: notIn of no value',
    entry: 'matchingParts',
    input: { above: 10, below: 20, low: 10, high: 20, unequal: 15, pattern: 'ab%', unlike: '%z', kinds: ['x', 'y', 'p'], others: [] },
    verifies: ['COND-10-1'],
  },
  { id: 'writeByLists: in and notIn of values', entry: 'writeByLists', input: { ids: [100], others: [100, 101], label: 'x' }, writes: true, dbState: [TAGS_STATE] },
  { id: 'writeByLists: in and notIn of no value', entry: 'writeByLists', input: { ids: [], others: [], label: 'x' }, writes: true, dbState: [TAGS_STATE], verifies: ['COND-10-1'] },
  // A duplicate, to ignore or to update.
  { id: 'createNewDoc: a document that is there is left as it is', entry: 'createNewDoc', input: { docId: '11111111-1111-1111-1111-111111111111', title: 'again' }, writes: true, dbState: [DOCS_STATE], verifies: ['FR-028-02', 'FR-028-05', 'CRUD-5-01', 'CRUD-5-1'] },
  { id: 'saveAccountReturning: the key of the row an upsert updates', entry: 'saveAccountReturning', input: { id: 9, email: 'ada@example.com', name: 'Ada L.' }, writes: true, dbState: [ACCOUNTS_STATE], verifies: ['FR-009-04', 'CRUD-5-01'] },
  { id: 'saveAccountReturning: the key of the row an upsert inserts', entry: 'saveAccountReturning', input: { id: 9, email: 'cy@example.com', name: 'Cy' }, writes: true, dbState: [ACCOUNTS_STATE], verifies: ['FR-009-04', 'CRUD-5-01'] },
  { id: 'saveTagsReturning: the keys of a row updated and of a row inserted', entry: 'saveTagsReturning', input: { rows: [{ id: 100, post_id: 10, label: 'again' }, { id: 103, post_id: 11, label: 'x' }] }, writes: true, dbState: [TAGS_STATE], verifies: ['FR-009-04', 'FR-028-05'] },
  // Rows of given primary keys.
  { id: 'postsOfIds: findById, a key given twice', entry: 'postsOfIds', input: { ids: [12, 10, 12] }, verifies: ['FR-029-02'] },
  { id: 'linesOfKeys: findById of two columns, a key twice and one of no row', entry: 'linesOfKeys', input: { rows: [{ order_id: 10, line_no: 1 }, { order_id: 10, line_no: 1 }, { order_id: 1, line_no: 10 }] }, verifies: ['FR-029-02'] },
  { id: 'linesOfKeys: findById of no key of two columns', entry: 'linesOfKeys', input: { rows: [] }, verifies: ['FR-029-02'] },
  // Caps a model sets for itself, and reads they let through.
  { id: 'cappedPostsOf: as many rows as the cap of the model', entry: 'cappedPostsOf', input: { authorId: 1 }, verifies: ['FR-031-02'] },
  { id: 'cappedPage: a size of the call is not capped', entry: 'cappedPage', input: { limit: 3 }, verifies: ['FR-031-06'] },
  {
    id: 'usersWithRelationLimits: a cap removed, a cap as large as the rows of all parents, and a limit per parent',
    entry: 'usersWithRelationLimits',
    input: {},
    relationFields: { freedPosts: ['id', 'author_id', 'title'], fittingPosts: ['id', 'author_id', 'title'], perParentPosts: ['id', 'author_id', 'title'] },
    verifies: ['FR-031-02', 'FR-031-06', 'FR-031-07'],
  },
  // A query with a parameter of the call, and computed columns.
  { id: 'queryOfAuthor: the parameter of the query and those of the conditions', entry: 'queryOfAuthor', input: { authorId: 1, minId: 11, limit: 2, offset: 0 }, verifies: ['FR-035-02', 'QM-1', 'QM-1-02'] },
  { id: 'queryOfAuthor: an offset and a lower bound of the conditions', entry: 'queryOfAuthor', input: { authorId: 1, minId: 10, limit: 1, offset: 1 }, verifies: ['FR-035-02'] },
  { id: 'queryOfAuthor: another author', entry: 'queryOfAuthor', input: { authorId: 2, minId: 10, limit: 2, offset: 0 }, verifies: ['FR-035-02'] },
  { id: 'authorTotals: count and maximum, also of an author with no post', entry: 'authorTotals', input: { minId: 1 } },
  { id: 'authorTotals: no row', entry: 'authorTotals', input: { minId: 99 } },
];

/** The GUARD cases: a read that goes over a row cap raises {@link LimitExceededError} with exact fields, on every dialect; {@link GuardCase.anyError} is another failure. */
// @implements GEN-10, LIMIT-1
interface GuardCase {
  readonly id: string;
  readonly entry: string;
  readonly input: Record<string, unknown>;
  readonly config: LimitConfigSpec;
  /** The call fails on a value of a row or of an argument, not on a row cap: only that it fails is the same in every language. */
  readonly anyError?: true;
  /** It writes, in a transaction of its own: what the tables hold after it. */
  readonly dbState?: readonly string[];
  /** The conditions of the requirements that this case shows, by itself or with the others of the same number. The test that runs the corpus, in each language, names them in its `@verifies`. */
  readonly verifies?: readonly string[];
}

// @implements GEN-10, LIMIT-1
const GUARD_CASES: readonly GuardCase[] = [
  {
    // FIND: author 1 has 2 posts.
    id: 'guard: the read overruns findHardLimit → throw',
    entry: 'posts',
    input: { authorId: 1 },
    config: { findHardLimit: 1 },
    verifies: ['FR-031-01'],
  },
  {
    // FIND: there are 3 posts, and the call gives no size.
    id: 'guard: a page size left out, and the read overruns findHardLimit → throw',
    entry: 'pageGiven',
    input: {},
    config: { findHardLimit: 2 },
    verifies: ['FR-031-01'],
  },
  {
    // RELATION: the 3 posts overrun the global cap of 2 — and the tags level below never runs, which
    // the vector's statement list shows.
    id: 'guard: the hasMany batch overruns hasManyHardLimit → throw',
    entry: 'usersWithPosts',
    input: {},
    config: { hasManyHardLimit: 2 },
    verifies: ['FR-031-01', 'FR-031-03'],
  },
  {
    // RELATION: a cap of 1 under the same 3 posts. The read stops one row past the cap, so the failure counts 2, not 3 (README.md@a93f47ca line 978).
    id: 'guard: the hasMany batch is read one row past hasManyHardLimit → throw (cap + 1)',
    entry: 'usersWithPosts',
    input: {},
    config: { hasManyHardLimit: 1 },
    verifies: ['FR-031-01', 'FR-031-04'],
  },
  {
    // RELATION: no global cap at all — the relation's OWN `hardLimit: 2` is what trips.
    id: 'guard: a per-relation hardLimit override → throw',
    entry: 'usersWithCappedPosts',
    input: {},
    config: {},
    verifies: ['FR-031-01', 'FR-031-03', 'FR-031-04', 'FR-031-05', 'FR-031-07'],
  },
  {
    // NULL: `name` is declared to hold none. The exec case of `namesOf` is the same statement for a row with a name.
    id: 'guard: a NULL in a column that holds no null → throw',
    entry: 'namesOf',
    input: { id: 2 },
    config: {},
    anyError: true,
    verifies: ['FR-019-01', 'GEN-16-01'],
  },
  // The caps a model sets for itself: in the statements of the modules every language runs.
  { id: 'guard: a read over the find cap of the model → throw', entry: 'cappedPage', input: {}, config: {}, verifies: ['FR-031-01', 'FR-031-04', 'FR-031-05'] },
  { id: 'guard: the rows of all parents over the relation cap of the model → throw', entry: 'usersWithLimitedPosts', input: {}, config: {}, verifies: ['FR-031-01', 'FR-031-04', 'FR-031-05'] },
  // A write that fails on something other than the duplicate it ignores.
  { id: 'guard: a NULL title in a create that ignores a duplicate → throw', entry: 'createNewDoc', input: { docId: '33333333-3333-3333-3333-333333333333', title: null }, config: {}, anyError: true, verifies: ['FR-028-02', 'CRUD-5-1'] },
  { id: 'guard: a NULL post id in a list that ignores duplicates → throw', entry: 'createNewTagDrafts', input: { rows: [{ id: 100, post_id: 11, label: 'there' }, { id: 103, post_id: null, label: 'x' }] }, config: {}, anyError: true, verifies: ['FR-028-02', 'CRUD-5-1'] },
  // A negative page: the statement is not sent.
  { id: 'guard: a negative LIMIT → throw', entry: 'pageGiven', input: { limit: -1 }, config: {}, anyError: true, verifies: ['COND-3'] },
  { id: 'guard: a negative OFFSET → throw', entry: 'pageGiven', input: { limit: 2, offset: -1 }, config: {}, anyError: true, verifies: ['COND-3'] },
  // A batch of nothing sends nothing, and is a write: outside a transaction it fails as one.
  { id: 'guard: a batch INSERT of no row, outside a transaction → throw', entry: 'createTags', input: { rows: [] }, config: {}, anyError: true, verifies: ['GEN-4-01'] },
  { id: 'guard: a batch UPDATE of no row, outside a transaction → throw', entry: 'relabelTagsReturning', input: { rows: [] }, config: {}, anyError: true, verifies: ['GEN-4-01'] },
  // A text that is no base64 is not written, and nothing before it is.
  { id: 'guard: bytes that are no base64, in a row → throw', entry: 'createFile', input: { id: 1, body: 'AP8' }, config: {}, anyError: true, dbState: [FILES_STATE], verifies: ['GEN-12-5'] },
  { id: 'guard: bytes that are no base64, in a batch INSERT → throw', entry: 'createFiles', input: { rows: [{ id: 1, body: 'AP8B' }, { id: 2, body: 'x!' }], sought: 'AP8B' }, config: {}, anyError: true, dbState: [FILES_STATE], verifies: ['GEN-12-5'] },
  { id: 'guard: bytes that are no base64, in a batch UPDATE → throw', entry: 'replaceFiles', input: { id: 1, body: 'AP8B', rows: [{ id: 1, body: '_w==' }], sought: 'AP8B' }, config: {}, anyError: true, dbState: [FILES_STATE], verifies: ['GEN-12-5'] },
];

// ══════════════════════════════════════════════════════════════════════════════
// Corpus generation — every expected field is CAPTURED from the pipeline.
// ══════════════════════════════════════════════════════════════════════════════

/**
 * What the corpus shows as a whole. A vector that every language runs (no `config`, as `buildLivedbCorpus` picks them)
 * carries these beside the conditions of its case.
 */
// @implements GEN-2
const CORPUS_VERIFIES: readonly string[] = ['GEN-1-01', 'GEN-2-01', 'GEN-15-01', 'CONF-1-01', 'FR-011-01', 'CR-018-01'];

// @implements GEN-2
function verifiesOf(own: readonly string[] | undefined, everyLanguage: boolean): { verifies?: readonly string[] } {
  const all = [...(everyLanguage ? CORPUS_VERIFIES : []), ...(own ?? [])];
  return all.length > 0 ? { verifies: all } : {};
}

/** Run one exec case on one dialect and capture everything the vector asserts. */
// @implements GEN-2
async function execVector(c: ExecCase, dialect: DialectName): Promise<ExecVector> {
  const { input } = c;
  const seam = c.uses === undefined ? await seamFor(dialect, c.config) : await modelsSeam(dialect, c.uses);
  try {
    const { result, statements, thrown } = await seam.call(c.entry, input, c.writes);
    // An exec case must RUN. A guard that fired here is the defect the case exists to disprove, so it
    // surfaces as a capture failure rather than a silently absent vector.
    if (thrown !== undefined) throw thrown;
    const dbState = c.dbState === undefined
      ? undefined
      : await Promise.all(c.dbState.map(async (query) => ({ query, rows: encodeValue(await seam.query(query)) })));
    if (c.relationFields !== undefined) {
      const problems = checkRelationContent(result, c.relationFields);
      if (problems.length > 0) {
        throw new Error(`conformance: case '${c.id}' [${dialect}] violates its relation CONTENT contract:\n  ${problems.join('\n  ')}`);
      }
    }
    return {
      name: `${c.id} [${dialect}]`,
      kind: 'exec',
      dialect,
      entry: c.entry,
      input: encodeValue(input),
      case: c.id,
      ...(c.config !== undefined ? { config: c.config } : {}),
      ...(c.uses !== undefined ? { uses: c.uses } : {}),
      expectedStatements: statements,
      expectedResult: encodeValue(result),
      ...(c.relationFields !== undefined ? { relationFields: c.relationFields } : {}),
      ...(dbState !== undefined ? { expectedDbState: dbState } : {}),
      ...verifiesOf(c.verifies, c.config === undefined),
    };
  } finally {
    await seam.close();
  }
}

/** The §10 cross-dialect invariant, enforced at CAPTURE: a case gives the IDENTICAL result, and leaves the identical DB state, on all three. */
// @implements CONF-1, COL-8
function assertDialectInvariant(c: ExecCase, vectors: readonly ExecVector[]): void {
  if (c.differs !== undefined) return;
  const compare = (v: ExecVector): string => JSON.stringify([v.expectedResult, v.expectedDbState]);
  const [head, ...rest] = vectors;
  for (const v of rest) {
    if (compare(v) !== compare(head)) {
      throw new Error(
        `conformance: case '${c.id}' is NOT dialect-invariant (§10) — ${head.dialect} produced ` +
          `${compare(head)} but ${v.dialect} produced ${compare(v)}`,
      );
    }
  }
}

/** Build ONE guard EXPECT-ERROR vector. */
// @implements GEN-10, LIMIT-1
async function guardVector(c: GuardCase, dialect: DialectName): Promise<ExpectErrorVector> {
  const seam = await seamFor(dialect, c.config);
  let outcome;
  let dbState: ExecVector['expectedDbState'];
  try {
    outcome = await seam.call(c.entry, c.input, c.dbState !== undefined);
    if (c.dbState !== undefined) dbState = await statesOf(seam, c.dbState);
  } finally {
    await seam.close();
  }
  const thrown = outcome.thrown;
  if (c.anyError === true ? thrown === undefined : !(thrown instanceof LimitExceededError)) {
    throw new Error(
      `conformance: guard case '${c.id}' did NOT throw on ${dialect} ` +
        `(got ${thrown === undefined ? 'no throw' : String(thrown)})`,
    );
  }
  return {
    name: `${c.id} [${dialect}]`,
    kind: 'expect-error',
    dialect,
    entry: c.entry,
    input: encodeValue(c.input),
    config: c.config,
    case: c.id,
    ...(dbState !== undefined ? { expectedDbState: dbState } : {}),
    expectedStatements: outcome.statements,
    expectedError: thrown instanceof LimitExceededError ? {
      name: 'LimitExceededError',
      limit: thrown.limit,
      count: thrown.actualCount,
      context: thrown.context,
      ...(thrown.modelName !== undefined ? { model: thrown.modelName } : {}),
      ...(thrown.relationName !== undefined ? { relation: thrown.relationName } : {}),
    } : undefined,
    ...verifiesOf(c.verifies, Object.keys(c.config).length === 0),
  };
}

/**
 * A state-assertion query's rows, read in the SAME integer model the runtime reads in: `safeIntegers`, so
 * an INTEGER column comes back a BigInt. Without it the SQLite leg reported a JS number where the
 * PostgreSQL and MySQL legs report bc's `int` (their integer type parsers are unconditional), and §10
 * rejected the vector as dialect-variant — the assertion, not the behaviour, was the thing that differed.
 */
/** Build a dialect-primitive vector capturing the reference `orderByNulls` output. */
// @implements COND-11
function orderByNullsVector(dialect: DialectName, dir: 'ASC' | 'DESC', nulls: 'FIRST' | 'LAST'): DialectVector {
  const expr = 'created_at';
  return {
    name: `orderByNulls ${dialect} ${dir} NULLS ${nulls}`,
    kind: 'dialect',
    dialect,
    primitive: 'orderByNulls',
    args: { expr, dir, nulls },
    expected: dialectFor(dialect).orderByNulls(expr, dir, nulls),
  };
}

/** What a file of `cases/` exports: the cases of one requirement (`cases/FR-028.ts`), written with the types and the queries exported here. */
// @implements GEN-2
interface CaseFile {
  readonly exec?: readonly ExecCase[];
  readonly guard?: readonly GuardCase[];
}

export { ACCOUNTS_STATE, CARDS_STATE, DOCS_STATE, LINES_STATE, NOTES_STATE, PHRASES_STATE, POSTS_STATE, STAMP_IDS_STATE, STAMPS_STATE, TAGS_STATE };
export type { ExecCase, GuardCase };

/** The cases of this file, then those of each file of `cases/` in the order of their names. An id is that of one case. */
// @implements GEN-2
export async function everyCase(): Promise<Required<CaseFile>> {
  const dir = join(HERE, 'cases');
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.ts')).sort() : [];
  const exec = [...EXEC_CASES];
  const guard = [...GUARD_CASES];
  for (const name of files) {
    const cases = (await import(pathToFileURL(join(dir, name)).href)) as CaseFile;
    if (cases.exec === undefined && cases.guard === undefined) throw new Error(`conformance: cases/${name} exports neither exec nor guard`);
    exec.push(...(cases.exec ?? []));
    guard.push(...(cases.guard ?? []));
  }
  const ids = [...exec, ...guard].map((c) => c.id);
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (twice.length > 0) throw new Error(`conformance: an id is given to more than one case: ${twice.join(', ')}`);
  return { exec, guard };
}

/** Generate the full corpus (list of suites). Every expected field is captured, not authored. */
// @implements GEN-2, GEN-15
export async function generateCorpus(): Promise<Suite[]> {
  // ── exec: the same declaration executed on SQLite + live PostgreSQL + live MySQL ───────────
  const cases = await everyCase();
  const exec: ExecVector[] = [];
  for (const c of cases.exec) {
    const vectors: ExecVector[] = [];
    // each vector is a request of its own: a request holds one connection per pool, and every vector
    // builds its own (tapped) pool over the shared live database pool
    for (const dialect of ALL_DIALECTS) vectors.push(await request(() => execVector(c, dialect)));
    assertDialectInvariant(c, vectors);
    exec.push(...vectors);
  }

  // ── guard: a read that goes over a row cap ─────────────────────────────────────────────────
  const guard: ExpectErrorVector[] = [];
  for (const c of cases.guard) {
    for (const dialect of ALL_DIALECTS) guard.push(await request(() => guardVector(c, dialect)));
  }

  // ── dialect: orderByNulls ──────────────────────────────────────────────────────────────────
  const dialect: DialectVector[] = [];
  for (const d of ALL_DIALECTS) {
    for (const dir of ['ASC', 'DESC'] as const) {
      for (const nulls of ['FIRST', 'LAST'] as const) dialect.push(orderByNullsVector(d, dir, nulls));
    }
  }

  return [
    { suite: 'exec', corpusVersion: CORPUS_VERSION, note: 'The methods of conformance/declarations.ts executed end-to-end on SQLite + live PostgreSQL + live MySQL. Each vector pins the statements the transport handed the driver AND what came back, asserted dialect-invariant (§10); a write also pins the resulting DB state; relation vectors carry a field-level content contract (#150).', vectors: exec },
    { suite: 'guard', corpusVersion: CORPUS_VERSION, note: 'The row caps of a read and of a relation: the statement reads LIMIT cap + 1, and the call throws LimitExceededError when it gets that many. The null-disable and explicit-LIMIT paths are exec vectors that must NOT throw. A vector without an expectedError reads a NULL in a column declared to hold none: the call fails.', vectors: guard },
    { suite: 'dialect', corpusVersion: CORPUS_VERSION, note: 'Dialect primitive orderByNulls: PG/SQLite native NULLS, MySQL IS NULL emulation.', vectors: dialect },
  ];
}

// ══════════════════════════════════════════════════════════════════════════════
// Runner: re-derive the reference and assert it equals the frozen corpus.
// ══════════════════════════════════════════════════════════════════════════════

// @implements GEN-2, GEN-15
export interface VectorResult {
  readonly name: string;
  readonly suite: string;
  readonly ok: boolean;
  readonly detail?: string;
}

// @implements GEN-2
function eq(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Re-execute ONE vector through the live pipeline and compare it to its frozen expected fields.
 * This is the conformance assertion; a language runner mirrors it against its own runtime.
 */
// @implements GEN-2, GEN-15
export async function runVector(v: Vector): Promise<VectorResult> {
  const base = { name: v.name, suite: v.kind === 'expect-error' ? 'guard' : v.kind };
  try {
    if (v.kind === 'exec') {
      const seam = v.uses === undefined ? await seamFor(v.dialect, v.config) : await modelsSeam(v.dialect, v.uses);
      let result: unknown;
      let statements: EncodedStatement[] = [];
      let thrown: unknown;
      let dbState: { query: string; rows: EncodedValue }[] = [];
      try {
        const called = await seam.call(v.entry, decodeValue(v.input) as Record<string, unknown>, v.expectedDbState !== undefined);
        result = called.result;
        statements = called.statements;
        thrown = called.thrown;
        dbState = await statesOf(seam, (v.expectedDbState ?? []).map((s) => s.query));
      } finally {
        await seam.close();
      }
      const problems: string[] = [];
      // An exec vector asserts the call RUNS. A guard that fired here (a cap that should have been
      // disabled or skipped) is reported as itself, not as a downstream result mismatch.
      if (thrown !== undefined) problems.push(`unexpected throw: ${thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : String(thrown)}`);
      if (!eq(statements, v.expectedStatements)) problems.push(`statements ${JSON.stringify(statements)} != ${JSON.stringify(v.expectedStatements)}`);
      if (!eq(encodeValue(result), v.expectedResult)) problems.push(`result ${JSON.stringify(encodeValue(result))} != ${JSON.stringify(v.expectedResult)}`);
      if (!eq(dbState, v.expectedDbState ?? [])) problems.push(`db state ${JSON.stringify(dbState)} != ${JSON.stringify(v.expectedDbState)}`);
      if (v.relationFields !== undefined) problems.push(...checkRelationContent(result, v.relationFields));
      return { ...base, ok: problems.length === 0, detail: problems.length === 0 ? undefined : problems.join('; ') };
    }
    if (v.kind === 'expect-error') {
      const seam = await seamFor(v.dialect, v.config);
      let outcome;
      let dbState;
      try {
        outcome = await seam.call(v.entry, decodeValue(v.input) as Record<string, unknown>, v.expectedDbState !== undefined);
        dbState = await statesOf(seam, (v.expectedDbState ?? []).map((s) => s.query));
      } finally {
        await seam.close();
      }
      const { thrown, statements } = outcome;
      if (v.expectedError === undefined ? thrown === undefined : !(thrown instanceof LimitExceededError)) {
        return { ...base, ok: false, detail: `expected ${v.expectedError?.name ?? 'a failure'}, got ${thrown === undefined ? 'no throw' : thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : String(thrown)}` };
      }
      const got = thrown instanceof LimitExceededError ? {
        name: thrown.name,
        limit: thrown.limit,
        count: thrown.actualCount,
        context: thrown.context,
        ...(thrown.modelName !== undefined ? { model: thrown.modelName } : {}),
        ...(thrown.relationName !== undefined ? { relation: thrown.relationName } : {}),
      } : undefined;
      const problems: string[] = [];
      if (!eq(dbState, v.expectedDbState ?? [])) problems.push(`db state ${JSON.stringify(dbState)} != ${JSON.stringify(v.expectedDbState)}`);
      if (!eq(got, v.expectedError)) problems.push(`error ${JSON.stringify(got)} != ${JSON.stringify(v.expectedError)}`);
      if (!eq(statements, v.expectedStatements)) problems.push(`statements ${JSON.stringify(statements)} != ${JSON.stringify(v.expectedStatements)}`);
      return { ...base, ok: problems.length === 0, detail: problems.length === 0 ? undefined : problems.join('; ') };
    }
    const got = dialectFor(v.dialect).orderByNulls(v.args.expr, v.args.dir, v.args.nulls);
    const ok = got === v.expected;
    return { ...base, ok, detail: ok ? undefined : `${JSON.stringify(got)} != ${JSON.stringify(v.expected)}` };
  } catch (e) {
    return { ...base, ok: false, detail: `threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}
