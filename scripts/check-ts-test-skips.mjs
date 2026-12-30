#!/usr/bin/env node
/**
 * The TypeScript suite's RUN GATE (#220) — the running counterpart of `check-reachable-test-gates.mjs`,
 * built on the same skeleton as the go one (`run-gate.mjs`).
 *
 *     npm run ts:test
 *
 * Nothing looked at vitest's skipped count. Every one of the nineteen files under `test/integration`
 * is wrapped in `describe.skipIf(skipIntegrationTests)` — `SKIP_INTEGRATION_TESTS === '1'`
 * (`test/helpers/setup.ts:13`) — an INVERTED switch, like php's `LITEDBMODEL_SKIP_LIVE`, that
 * `livedb-gates.env` does not declare because it is not a `LITEDBMODEL_*` name. Measured on this tree
 * with one `it.skip` and one `it.todo` added to a unit file:
 *
 *     numTotalTests 83   pending 1   todo 1   success TRUE
 *
 * `success` is true with tests skipped, so an inherited `SKIP_INTEGRATION_TESTS=1` would take the
 * whole live-PG/MySQL half of the TS suite out of the run and report green. The budget below is what
 * closes that: the gate does not need to know the variable's name, only that nothing skipped.
 *
 * The run is then checked against what the TREE holds:
 *
 *   - the OUTCOMES come from `--reporter=json`, vitest's own machine-readable report: one entry per
 *     test FILE, each with its assertion results and their statuses.
 *   - the FILES come from the TREE, by globbing {@link INCLUDE} — this gate's OWN statement of what the
 *     suite is, required to EQUAL `vitest.config.ts`'s `include` but never read from it. Deliberately
 *     the filesystem and NOT anything vitest reports — not
 *     `vitest list`, not its module graph — because a narrowed `include` narrows what vitest would say
 *     exactly as much as it narrows the run, and the run cannot report a file it was never told about:
 *
 *         a path argument            `vitest run test/unit` — leaving test/scp, test/parity and
 *                                    test/integration (1138 tests) out of CI with the job green
 *                                    (#168). That command was `test:ci` in package.json, still called
 *                                    by four workflows including a pull_request one, until #220
 *                                    deleted the alias and the steps; clause D of
 *                                    check-reachable-test-gates.mjs is what keeps it deleted
 *         a narrowed `include`       the same, one level down in the config
 *         `--testNamePattern`        every file still reported, but with no tests in it — which is why
 *                                    a file must report at least ONE test, not merely appear
 *         a file that fails to LOAD  measured: an import error puts the file in the report with zero
 *                                    assertion results, `numTotalTests 0`, `success false`
 *
 * A count FLOOR would be no use here (delete one test, add another) and a whole-suite inventory of
 * test names would need editing on every commit. Per FILE is the granularity that is both stable and
 * enforceable — plus {@link LIVE_FILES}, an inventory of just the live-DB files, because a source
 * scan cannot miss a file that has been DELETED.
 *
 * It is red when any of the following holds, and prints its green line only when none does:
 *
 *   - a gate `livedb-gates.env` declares is not open in this process — checked before anything runs.
 *     The TS suite reads none of them by name (it has its own inverted switch), but they are the SSoT
 *     for "the live stack is up", CI opens them in one step for every language, and `npm test` here
 *     runs the integration suite against the same real PG + MySQL;
 *   - vitest could not be started, or was killed by a signal;
 *   - vitest wrote no report at all;
 *   - a failing test, each NAMED;
 *   - a skipped or todo test — budget {@link SKIP_BUDGET};
 *   - a test file in the tree that reported NO test: it did not run;
 *   - a file in the report that is not in the tree — the glob is then wrong, and a rule built on a
 *     wrong glob passes vacuously;
 *   - `LIVE_FILES` disagreeing with the tree in EITHER direction;
 *   - no test at all: the suite never ran;
 *   - vitest exiting non-zero for a reason none of the above explains. Unmodelled ⇒ red.
 *
 * Then PHASE 2, at the bottom of this file: the live files are run AGAIN against a database that is NOT
 * THERE, and a test that PASSES anyway never dialled one. 423 tests across the live files, none
 * passing except the ones in OFFLINE_TESTS.
 *
 * #230 stopped this from LYING for `Mysql.test.ts`: it reported all 28 as PASSED with no MySQL —
 * `isMysqlAvailable()` failed and every test then did `if (!mysqlAvailable) return;`, a PASS for a test
 * that executed nothing, indistinguishable in the output from a real run and invisible to a skip budget
 * because it does not skip. Its `beforeAll` now THROWS (fail-closed, as rust's `require_live_db` panics),
 * so those 28 report SKIPPED and no longer PASS without a server. They still do not RUN their bodies
 * against the dead server, though, so — like every hook-guarded file — phase 2 learns nothing about an
 * emptied body there (below); it reads a body only where the test's OWN body dials, e.g. Postgres.
 *
 * Not proven, and it falls GREEN: that a leg asserted anything USEFUL about what it read. A body reduced
 * to a bare connect dials, so it satisfies both phases. Nor does phase 2 learn anything about a file
 * whose HOOKS fail without a server (`PkeyResult`, and every file that skips itself): its tests never
 * run, so none of them can pass — measured, an early `return` planted in one of them changed nothing,
 * while the same `return` in `Postgres.test.ts`, whose tests do run, was caught by name.
 */
import { readFileSync, globSync, mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { assertGatesOpen, runOwned, mustHaveStarted, exitProblem, report, UNREACHABLE } from './run-gate.mjs';
import { GATES_ENV } from './livedb-gates.mjs';

// @implements CI-1
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
/**
 * What the suite IS, stated here and glob-matched against the filesystem.
 *
 * Deliberately this gate's OWN statement, not a value shared with `vitest.config.ts`. Sharing it looked
 * like removing a duplicate and was a net loss of detection: with one constant, narrowing it in one
 * place narrowed the run AND the check together. Measured — narrowing the shared constant to
 * `test/{unit,integration}/**` left `test/scp` (17 files) and `test/parity` (2) out of the run with the
 * gate reporting "13 of the 13 test files the tree holds" and only the LIVE_FILES clause complaining,
 * while the same narrowing applied to vitest.config.ts alone was `❌ 38 test file(s) the tree holds
 * reported NO test`. Two statements that must AGREE is the mechanism; one statement is a single point
 * of failure.
 *
 * Agreement in the other direction is asserted below: a config `include` WIDER than this would run
 * files this gate never asks about.
 */
// @implements CI-1
const INCLUDE = 'test/**/*.test.ts';

/**
 * `vitest.config.ts`'s own `include`, read as text — the only thing here that reads that file, and only
 * to require it to be EXACTLY {@link INCLUDE}. Not an enumeration: if the pattern cannot be found the
 * gate is red, and if it differs the gate is red, so the two statements cannot drift in either
 * direction.
 */
// @implements CI-1
const CONFIG_INCLUDE = /^\s*include:\s*\[([^\]]*)\]/m;

/**
 * How many vitest tests may skip. ZERO: the only conditional in the suite is
 * `describe.skipIf(skipIntegrationTests)` on the live-DB files, and CI runs them with the stack up.
 * `it.todo` counts against this too — a todo is a test that does not run. Raising this is a decision
 * about coverage, not a formality: name the tests and why.
 */
// @implements CI-1
const SKIP_BUDGET = 0;

/**
 * The live-DB test FILES — the ones that only mean anything with a real PG/MySQL behind them, and the
 * ones whose disappearance is invisible: a glob cannot miss a file that is not there.
 *
 * Derived, not guessed: exactly the files under `test/integration`, every one of which gates itself on
 * `SKIP_INTEGRATION_TESTS` and connects to `TEST_DB_*`/`TEST_MYSQL_*`. Bidirectional, so adding a
 * live-DB file without listing it here is red too.
 *
 * Removing a name is a decision about coverage, not a formality: say which file and why.
 */
// @implements CI-1
const LIVE_FILES = [
  'test/integration/RelationLimits.test.ts',
  'test/integration/DayAfter.test.ts',
  'test/integration/PgBits.test.ts',
  'test/integration/NamedLists.test.ts',
  'test/integration/NumericLists.test.ts',
  'test/integration/MysqlOneTuple.test.ts',
  'test/integration/MysqlOffsetTimes.test.ts',
  'test/integration/MysqlBatchNumbers.test.ts',
  'test/integration/BytesWritten.test.ts',
  'test/integration/BytesRelation.test.ts',
  'test/integration/BatchValues.test.ts',
  'test/integration/JoinedKeys.test.ts',
  'test/integration/RowLocks.test.ts',
  'test/integration/FindByIdOptions.test.ts',
  'test/integration/AcquiredConnectionDestroy.test.ts',
  'test/integration/BatchListValues.test.ts',
  'test/integration/BatchMixedBytes.test.ts',
  'test/integration/BatchSameAsAlone.test.ts',
  'test/integration/BoundBehaviors.test.ts',
  'test/integration/BoundColumns.test.ts',
  'test/integration/BoundJson.test.ts',
  'test/integration/ArrayColumns.test.ts',
  'test/integration/BigintArray.test.ts',
  'test/integration/BoundLists.test.ts',
  'test/integration/BoundValues.test.ts',
  'test/integration/ColumnConditions.test.ts',
  'test/integration/ConcurrentRequests.test.ts',
  'test/integration/ConnectionErrorRetry.test.ts',
  'test/integration/ConnectionRouting.test.ts',
  'test/integration/ConnectionSettings.test.ts',
  'test/integration/DateColumns.test.ts',
  'test/integration/DatetimeArrays.test.ts',
  'test/integration/DatetimeTimezone.test.ts',
  'test/integration/DeclaredTypeContract.test.ts',
  'test/integration/DocumentedBehavior.test.ts',
  'test/integration/EmitterEndToEnd.test.ts',
  'test/integration/EmptyLists.test.ts',
  'test/integration/EmptyOrConditions.test.ts',
  'test/integration/EveryRowWrites.test.ts',
  'test/integration/FastifyRequestScope.test.ts',
  'test/integration/FunctionLeaves.test.ts',
  'test/integration/JsonDocuments.test.ts',
  'test/integration/LargeVolume.test.ts',
  'test/integration/HooksCorpus.test.ts',
  'test/integration/LazyRelation.test.ts',
  'test/integration/LeafValues.test.ts',
  'test/integration/ListValuesWrites.test.ts',
  'test/integration/ListLimit.test.ts',
  'test/integration/LostValues.test.ts',
  'test/integration/FourByteKeys.test.ts',
  'test/integration/InnerNames.test.ts',
  'test/integration/Lists.test.ts',
  'test/integration/DecimalKeys.test.ts',
  'test/integration/ListsInOr.test.ts',
  'test/integration/ListValues.test.ts',
  'test/integration/MultiDB.test.ts',
  'test/integration/LeftOutConditions.test.ts',
  'test/integration/Mysql.test.ts',
  'test/integration/MysqlBit.test.ts',
  'test/integration/MysqlDecimalList.test.ts',
  'test/integration/MysqlListOfTimes.test.ts',
  'test/integration/MysqlListsAsOne.test.ts',
  'test/integration/MysqlNumbers.test.ts',
  'test/integration/MysqlReturning.test.ts',
  'test/integration/MysqlTls.test.ts',
  'test/integration/MysqlTupleList.test.ts',
  'test/integration/MysqlUnknownColumn.test.ts',
  'test/integration/ValuesOneByOne.test.ts',
  'test/integration/NamedDbCodegen.test.ts',
  'test/integration/OutsideValues.test.ts',
  'test/integration/PgStatements.test.ts',
  'test/integration/NestedLists.test.ts',
  'test/integration/PgValues.test.ts',
  'test/integration/PhaseF2ReadContract.test.ts',
  'test/integration/PkeyResult.test.ts',
  'test/integration/Postgres.test.ts',
  'test/integration/PostgresTlsConfig.test.ts',
  'test/integration/QueryModelRelation.test.ts',
  'test/integration/QueryModelRows.test.ts',
  'test/integration/ReadmeConformance.test.ts',
  'test/integration/RelationKeys.test.ts',
  'test/integration/RequestRequirements.test.ts',
  'test/integration/TransactionEnd.test.ts',
  'test/integration/BrokenConnections.test.ts',
  'test/integration/RelationNestedGraph.test.ts',
  'test/integration/ResultTypes.test.ts',
  'test/integration/ScpDialect.test.ts',
  'test/integration/ScpMiddleware.test.ts',
  'test/integration/ColumnRequirements.test.ts',
  'test/integration/ConnectionRequirements.test.ts',
  'test/integration/NullConditions.test.ts',
  'test/integration/Scopes.test.ts',
  'test/integration/SelectShapes.test.ts',
  'test/integration/SkipPattern.test.ts',
  'test/integration/SkipPlaces.test.ts',
  'test/integration/SkippedValues.test.ts',
  'test/integration/SqlAsValue.test.ts',
  'test/integration/TextKeys.test.ts',
  'test/integration/TransactionModels.test.ts',
  'test/integration/TransactionControlHooks.test.ts',
  'test/integration/TransactionRolledBack.test.ts',
  'test/integration/JoinedColumns.test.ts',
  'test/integration/PostgresBit.test.ts',
  'test/integration/QueryModelKeys.test.ts',
  'test/integration/TextComparisons.test.ts',
  'test/integration/SqlFragmentValues.test.ts',
  'test/integration/SqlInLists.test.ts',
  'test/integration/SqlValuesWritten.test.ts',
  'test/integration/TransactionConnection.test.ts',
  'test/integration/TxBoundary.test.ts',
  'test/integration/TxCompleteness.test.ts',
  'test/integration/TxIsolation.test.ts',
  'test/integration/UndefinedValues.test.ts',
  'test/integration/UserPoolRequestScope.test.ts',
  'test/integration/UuidPk.test.ts',
  'test/integration/ValueKeys.test.ts',
  'test/integration/TupleListElement.test.ts',
  'test/integration/WaysOfWriting.test.ts',
];

/**
 * Files under test/integration that need NO server, so phase 2 says nothing about them. Measured
 * against 127.0.0.1:1: every test in each PASSES, none fails and none skips — in-memory SQLite
 * (`Sqlite.test.ts`), middleware-wiring assertions over it (`MiddlewareHooks.test.ts`), what its driver is given
 * (`SqliteStatements.test.ts`) and two connections to a file (`SqliteRowLock.test.ts`).
 *
 * Together with LIVE_FILES this partitions the directory, and BOTH directions are checked against the
 * tree below: a new file in test/integration must be classified, and a listed one that is gone is red.
 */
// @implements CI-1
const OFFLINE_FILES = ['test/integration/MiddlewareHooks.test.ts', 'test/integration/Sqlite.test.ts', 'test/integration/SqliteRowLock.test.ts', 'test/integration/SqliteStatements.test.ts'];

/**
 * The individual tests INSIDE a live file that legitimately pass with no server, and must — the same
 * device php's and python's gates use for their offline corpus checks.
 *
 * A live file that runs a suite on each database runs its SQLite leg in-process while its PG/MySQL legs skip
 * or fail. Beside those: `MultiDB` asserts class structure that needs no connection, `Postgres` has one
 * error-path test that throws before dialling, `Scopes` has tests of a `createDBBase()` base over SQLite and
 * over the code generated of it, and `WaysOfWriting` has a test that is checked by the compiler. Naming them
 * is what lets the rule for everything else be absolute: a live test that PASSES without a server never
 * dialled one.
 *
 * BIDIRECTIONAL: an entry that does NOT pass against the unreachable server is misclassified (it needs
 * a database, so it must not be excused), and an entry whose test is gone is stale.
 */
// @implements CI-1
const OFFLINE_TESTS = [
  "test/integration/BatchValues.test.ts › sqlite create",
  "test/integration/BatchValues.test.ts › sqlite createSome",
  "test/integration/BatchValues.test.ts › sqlite save",
  "test/integration/BatchValues.test.ts › sqlite change",
  "test/integration/BatchValues.test.ts › sqlite writes the values the call gave, in its order",
  "test/integration/BatchValues.test.ts › sqlite sends the rows as lists, and those of the generated code as records, each by one parameter",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite hasMany: children",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite hasMany: first",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite hasMany: ofTenant",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite hasMany: firstOfTenant",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite hasOne",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite the texts and the bytes of one key column, the text at 0",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite the texts and the bytes of one key column, the text at 1",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite the texts and the bytes of one key column, the text at 2",
  "test/integration/BytesRelation.test.ts › a relation by bytes on sqlite belongsTo",
  "test/integration/BytesWritten.test.ts › bytes written on sqlite create",
  "test/integration/BytesWritten.test.ts › bytes written on sqlite create over a row",
  "test/integration/BytesWritten.test.ts › bytes written on sqlite createMany",
  "test/integration/BytesWritten.test.ts › bytes written on sqlite createMany over the rows",
  "test/integration/BytesWritten.test.ts › bytes written on sqlite update",
  "test/integration/BytesWritten.test.ts › bytes written on sqlite updateMany",
  "test/integration/BytesWritten.test.ts › bytes written on sqlite returns the keys of the rows it wrote",
  "test/integration/BytesWritten.test.ts › bytes written on sqlite a text beside bytes is its UTF-8",
  "test/integration/Lists.test.ts › lists (sqlite) a list of id names its rows",
  "test/integration/Lists.test.ts › lists (sqlite) a list of b names its rows",
  "test/integration/Lists.test.ts › lists (sqlite) a list of s names its rows",
  "test/integration/Lists.test.ts › lists (sqlite) a list of c names its rows",
  "test/integration/Lists.test.ts › lists (sqlite) a list of u names its rows",
  "test/integration/Lists.test.ts › lists (sqlite) a list of at names its rows",
  "test/integration/Lists.test.ts › lists (sqlite) a list of d names its rows",
  "test/integration/Lists.test.ts › lists (sqlite) a list of m names its rows",
  "test/integration/Lists.test.ts › lists (sqlite) a list of booleans, of no value, and with NULL in it",
  "test/integration/Lists.test.ts › lists (sqlite) a list where one value is taken is refused, unless the column holds lists",
  "test/integration/Lists.test.ts › lists (sqlite) a list that holds SQL names the rows of the SQL and of the values",
  "test/integration/Lists.test.ts › lists (sqlite) byte strings are written, and name their rows, as their bytes",
  "test/integration/Lists.test.ts › lists (sqlite) byte strings are written and compared as their bytes as keys: of upserts, updateMany, key lists and relations",
  "test/integration/Lists.test.ts › lists (sqlite) an empty list holds for no row, NOT IN included",
  "test/integration/Lists.test.ts › lists (sqlite) what stands before the column stays outside of the NOT",
  "test/integration/Lists.test.ts › lists (sqlite) a list in a subquery, and of a column no type is declared for",
  "test/integration/Lists.test.ts › lists (sqlite) a set of keys, single and composite",
  "test/integration/Lists.test.ts › lists (sqlite) of 130,000 values is written",
  "test/integration/Lists.test.ts › lists (sqlite) writes 130,000 rows and gives their keys",
  "test/integration/Lists.test.ts › lists (sqlite) the keys of a relation are one parameter, or one per key column",
  "test/integration/Lists.test.ts › lists (sqlite) uses the index of its column",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) eitherHas",
  "test/integration/LostValues.test.ts › sqlite a time that is none, in a column of any type, fails, however it is written",
  "test/integration/RelationKeys.test.ts › a relation to one row by a column of bytes sqlite: a key without a row is null, alone and beside a text that is written in another way",
  "test/integration/RelationKeys.test.ts › a relation with a limit to a model that selects an expression sqlite: is read by DBModel, and by the same statement in the generated code",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite found",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite first",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite either",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite byTime",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite ofBoth",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite byId",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite open",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite known",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite alone",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite found gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite first gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite either gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite byTime gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite ofBoth gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite byId gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite open gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite known gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite alone gives the rows of its keys",
  "test/integration/JoinedKeys.test.ts › a list of keys of two columns in a join, on sqlite SQL in a key is of the same columns",
  "test/integration/RelationLimits.test.ts › relations of more rows than hasManyHardLimit, on sqlite withChildren",
  "test/integration/RelationLimits.test.ts › relations of more rows than hasManyHardLimit, on sqlite withFirst",
  "test/integration/RelationLimits.test.ts › relations of more rows than hasManyHardLimit, on sqlite withParent",
  "test/integration/RelationLimits.test.ts › relations of more rows than hasManyHardLimit, on sqlite hasOne and belongsTo give each row its own",
  "test/integration/RelationLimits.test.ts › the limit of a relation, on sqlite byOne is a count of rows, or fails before its statement is sent",
  "test/integration/RelationLimits.test.ts › the limit of a relation, on sqlite byTwo is a count of rows, or fails before its statement is sent",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite plain",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite page",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite none",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite joined",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite joinedMany",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite grouped",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite joinedAs",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite appended",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite ofCte",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite pairs",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite pairsJoined",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite queried",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite queriedWith",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite found",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite foundEither",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite foundJoined",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite foundWhere",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite plain gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite page gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite none gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite joined gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite joinedMany gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite grouped gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite joinedAs gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite appended gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite ofCte gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite pairs gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite pairsJoined gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite queried gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite queriedWith gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite found gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite foundEither gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite foundJoined gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite foundWhere gives the rows its options ask for",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite gives no other rows where the tableName is of two tables: which has the key is not told",
  "test/integration/FindByIdOptions.test.ts › the options of findById, on sqlite the order and the grouping of the model are not added",
  "test/integration/RowLocks.test.ts › a read of a query with a lock, on sqlite fails before a statement is sent",
  "test/integration/RowLocks.test.ts › a read of a query with a lock, on sqlite is not generated: QueryLockRepo",
  "test/integration/RowLocks.test.ts › a read of a query with a lock, on sqlite is not generated: QueryByIdLockRepo",
  "test/integration/RowLocks.test.ts › a read of a query with a lock, on sqlite is not generated: CteLockRepo",
  "test/integration/JoinedColumns.test.ts › in Asia/Tokyo sqlite compares a list as the column of the joined table does",
  "test/integration/JoinedColumns.test.ts › in Asia/Tokyo sqlite compares a composite key with a column of the joined table",
  "test/integration/JoinedColumns.test.ts › in Asia/Tokyo sqlite updates and deletes the rows of a composite key, compared as the columns do",
  "test/integration/JoinedColumns.test.ts › in Asia/Tokyo sqlite compares the value of a method of a column of the joined table as that column does",
  "test/integration/JoinedColumns.test.ts › in Asia/Tokyo sqlite compares a value by its own type where the column of the joined table is written as text",
  "test/integration/JoinedColumns.test.ts › in Asia/Tokyo sqlite finds a row by the Date it is written with, whichever way the condition is written",
  "test/integration/JoinedColumns.test.ts › in Asia/Tokyo sqlite compares a composite key of a model of a query, whose name no table has",
  "test/integration/JoinedColumns.test.ts › in UTC sqlite compares a list as the column of the joined table does",
  "test/integration/JoinedColumns.test.ts › in UTC sqlite compares a composite key with a column of the joined table",
  "test/integration/JoinedColumns.test.ts › in UTC sqlite updates and deletes the rows of a composite key, compared as the columns do",
  "test/integration/JoinedColumns.test.ts › in UTC sqlite compares the value of a method of a column of the joined table as that column does",
  "test/integration/JoinedColumns.test.ts › in UTC sqlite compares a value by its own type where the column of the joined table is written as text",
  "test/integration/JoinedColumns.test.ts › in UTC sqlite finds a row by the Date it is written with, whichever way the condition is written",
  "test/integration/JoinedColumns.test.ts › in UTC sqlite compares a composite key of a model of a query, whose name no table has",
  "test/integration/JoinedColumns.test.ts › in Asia/Tokyo sqlite takes no number for a text of the joined table, and no Date for a day",
  "test/integration/JoinedColumns.test.ts › in UTC sqlite takes no number for a text of the joined table, and no Date for a day",
  "test/integration/JoinedColumns.test.ts › a name of the model that stands for something else in a condition on sqlite is a column of the other table in a subquery, in a read, an update and a delete",
  "test/integration/QueryModelKeys.test.ts › a model of withQuery() on sqlite keyed",
  "test/integration/QueryModelKeys.test.ts › a model of withQuery() on sqlite named",
  "test/integration/QueryModelKeys.test.ts › a model of withQuery() on sqlite is read by a composite key and by a list",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite updateMany of a list of keys fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite updateMany of lists of keys fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite updateMany of lists of values fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite createMany of a list of values fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite createMany of a list of keys fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite upsert of lists of keys fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite createMany of an object fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite delete of a list in a list of a condition fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite delete of a list in a list of a sql condition fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite update of a list in a list of a condition fails and changes no row",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite findById of a list in place of a key fails",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite the generated code changes no row by a list in place of one value",
  "test/integration/BatchListValues.test.ts › a list for a column of a batch write on sqlite takes the list of an array column in a batch write",
  "test/integration/BatchMixedBytes.test.ts › bytes and other values of one column on sqlite createMany stores each value",
  "test/integration/BatchMixedBytes.test.ts › bytes and other values of one column on sqlite updateMany stores each value",
  "test/integration/BatchMixedBytes.test.ts › bytes and other values of one column on sqlite 7 is no value of the column, and no row is written",
  "test/integration/BatchMixedBytes.test.ts › bytes and other values of one column on sqlite 7n is no value of the column, and no row is written",
  "test/integration/BatchMixedBytes.test.ts › bytes and other values of one column on sqlite true is no value of the column, and no row is written",
  "test/integration/BatchMixedBytes.test.ts › bytes and other values of one column on sqlite Thu Jan 01 1970 00:00:00 GMT+0000 (Coordinated Universal Time) is no value of the column, and no row is written",
  "test/integration/BatchMixedBytes.test.ts › bytes and other values of one column on sqlite { n: 10n } is no value of the column, and no row is written",
  "test/integration/BatchMixedBytes.test.ts › bytes and other values of one column on sqlite 1 is no value of the column, and no row is written",
  "test/integration/BatchSameAsAlone.test.ts › numbers on sqlite floats of every size are written and found as they are",
  "test/integration/BatchSameAsAlone.test.ts › numbers on sqlite a text of a number is the text a row written alone has, and is found by it",
  "test/integration/BoundBehaviors.test.ts › sqlite a middleware of a method runs the method: it is given the model and its conditions",
  "test/integration/BoundBehaviors.test.ts › sqlite a relation that was not read with the row is read when it is used, for all the rows at once",
  "test/integration/BoundBehaviors.test.ts › sqlite bornToday",
  "test/integration/BoundBehaviors.test.ts › sqlite byIds",
  "test/integration/BoundBehaviors.test.ts › sqlite byStatus",
  "test/integration/BoundBehaviors.test.ts › sqlite pageOf",
  "test/integration/BoundBehaviors.test.ts › sqlite pageOfNames",
  "test/integration/BoundBehaviors.test.ts › sqlite pageBut",
  "test/integration/BoundBehaviors.test.ts › sqlite counted",
  "test/integration/BoundBehaviors.test.ts › sqlite create",
  "test/integration/BoundBehaviors.test.ts › sqlite createMany",
  "test/integration/BoundBehaviors.test.ts › sqlite createSome",
  "test/integration/BoundBehaviors.test.ts › sqlite createWithPost",
  "test/integration/BoundBehaviors.test.ts › sqlite events",
  "test/integration/BoundBehaviors.test.ts › sqlite fails as the method does: a limit, a write outside a transaction, an error of the database",
  "test/integration/BoundBehaviors.test.ts › sqlite findByEmail",
  "test/integration/BoundBehaviors.test.ts › sqlite invite",
  "test/integration/BoundBehaviors.test.ts › sqlite join",
  "test/integration/BoundBehaviors.test.ts › sqlite matching",
  "test/integration/BoundBehaviors.test.ts › sqlite nestedUpdate",
  "test/integration/BoundBehaviors.test.ts › sqlite patch",
  "test/integration/BoundBehaviors.test.ts › sqlite postDetail",
  "test/integration/BoundBehaviors.test.ts › sqlite rename",
  "test/integration/BoundBehaviors.test.ts › sqlite retitle",
  "test/integration/BoundBehaviors.test.ts › sqlite search",
  "test/integration/BoundBehaviors.test.ts › sqlite setStatus",
  "test/integration/BoundBehaviors.test.ts › sqlite sqlEscape",
  "test/integration/BoundBehaviors.test.ts › sqlite sqlIn",
  "test/integration/BoundBehaviors.test.ts › sqlite sqlInside",
  "test/integration/BoundBehaviors.test.ts › sqlite sqlNull",
  "test/integration/BoundBehaviors.test.ts › sqlite sqlRange",
  "test/integration/BoundBehaviors.test.ts › sqlite titles",
  "test/integration/BoundBehaviors.test.ts › sqlite updateChunks",
  "test/integration/BoundBehaviors.test.ts › sqlite updateSome",
  "test/integration/BoundBehaviors.test.ts › sqlite upsert",
  "test/integration/BoundBehaviors.test.ts › sqlite usersWithCappedPosts",
  "test/integration/BoundBehaviors.test.ts › sqlite usersWithComments",
  "test/integration/BoundBehaviors.test.ts › sqlite usersWithPosts",
  "test/integration/BoundBehaviors.test.ts › sqlite usersWithTitled",
  "test/integration/BoundBehaviors.test.ts › sqlite with no row to write and no parent, sends no statement",
  "test/integration/BoundBehaviors.test.ts › sqlite withPosts",
  "test/integration/BoundBehaviors.test.ts › sqlite members",
  "test/integration/BoundBehaviors.test.ts › sqlite named",
  "test/integration/BoundBehaviors.test.ts › sqlite remove",
  "test/integration/BoundBehaviors.test.ts › sqlite the hooks of an operation kind, on the generated methods fires the matching op-kind hook (find/create/update/delete/query), before/after observed",
  "test/integration/BoundBehaviors.test.ts › sqlite the hooks of an operation kind, on the generated methods RED proof: a hook of a DIFFERENT kind does not fire",
  "test/integration/BoundBehaviors.test.ts › sqlite the hooks of an operation kind, on the generated methods method hooks compose in first-registered-outermost order + can add conditions",
  "test/integration/BoundBehaviors.test.ts › sqlite the hooks of an operation kind, on the generated methods Model.query fires a query method hook AND flows through the execute seam",
  "test/integration/BoundBehaviors.test.ts › sqlite the hooks of an operation kind, on the generated methods a query method hook fires around Model.query, and is given the model, the statement and its params",
  "test/integration/BoundBehaviors.test.ts › sqlite the hooks of an operation kind, on the generated methods the TenantMiddleware of the README runs as written",
  "test/integration/BoundColumns.test.ts › sqlite add",
  "test/integration/BoundColumns.test.ts › sqlite all",
  "test/integration/BoundColumns.test.ts › sqlite owners",
  "test/integration/BoundColumns.test.ts › sqlite reads an integer of any size through a middleware that gives rows of its own",
  "test/integration/BoundColumns.test.ts › sqlite some",
  "test/integration/BoundColumns.test.ts › sqlite withOwner",
  "test/integration/BoundJson.test.ts › sqlite JSON",
  "test/integration/ArrayColumns.test.ts › sqlite a list is stored as DBModel stores it, and has the same elements on every database",
  "test/integration/ArrayColumns.test.ts › called by the application, on sqlite write",
  "test/integration/ArrayColumns.test.ts › called by the application, on sqlite writeOwn",
  "test/integration/ArrayColumns.test.ts › called by the application, on sqlite writeMany",
  "test/integration/ArrayColumns.test.ts › called by the application, on sqlite change",
  "test/integration/ArrayColumns.test.ts › called by the application, on sqlite changeMany",
  "test/integration/ArrayColumns.test.ts › a null element of intArray() and stringArray() on sqlite fails as the generated rows do, and is no 0 or \"null\"",
  "test/integration/ArrayColumns.test.ts › intArray() past the safe integers on sqlite fails on such an element, and does not round it or give an empty list",
  "test/integration/BigintArray.test.ts › bigintArray() called by the application, on sqlite change",
  "test/integration/BigintArray.test.ts › bigintArray() called by the application, on sqlite changeMany",
  "test/integration/BigintArray.test.ts › bigintArray() called by the application, on sqlite read",
  "test/integration/BigintArray.test.ts › bigintArray() called by the application, on sqlite write",
  "test/integration/BigintArray.test.ts › bigintArray() called by the application, on sqlite writeMany",
  "test/integration/BigintArray.test.ts › bigintArray() on sqlite writes and reads the ends of the 64-bit integers as they are, in DBModel and in the generated code",
  "test/integration/BigintArray.test.ts › bigintArray() read outside a transaction, on sqlite read",
  "test/integration/ArrayColumns.test.ts › the converter of an element of the generated rows of intArray() fails as the model does",
  "test/integration/BoundLists.test.ts › sqlite TEXT '[\"a\",\"1\"]'",
  "test/integration/BoundLists.test.ts › sqlite TEXT '[1,2]'",
  "test/integration/BoundLists.test.ts › sqlite TEXT '[1.5,null]'",
  "test/integration/BoundLists.test.ts › sqlite TEXT '[true,null]'",
  "test/integration/BoundLists.test.ts › sqlite TEXT '[\"2026-01-02 03:04:05+00\",null]'",
  "test/integration/BoundLists.test.ts › sqlite TEXT '[]'",
  "test/integration/BoundLists.test.ts › sqlite TEXT '{\"a\":1}'",
  "test/integration/BoundLists.test.ts › sqlite TEXT 'abc'",
  "test/integration/BoundLists.test.ts › sqlite TEXT '5'",
  "test/integration/BoundLists.test.ts › sqlite INTEGER 5",
  "test/integration/BoundValues.test.ts › sqlite both",
  "test/integration/BoundValues.test.ts › sqlite bump",
  "test/integration/BoundValues.test.ts › sqlite byFlag",
  "test/integration/BoundValues.test.ts › sqlite byFloat",
  "test/integration/BoundValues.test.ts › sqlite byInteger",
  "test/integration/BoundValues.test.ts › sqlite byList",
  "test/integration/BoundValues.test.ts › sqlite byRevision",
  "test/integration/BoundValues.test.ts › sqlite bySome",
  "test/integration/BoundValues.test.ts › sqlite byText",
  "test/integration/BoundValues.test.ts › sqlite lists",
  "test/integration/BoundValues.test.ts › sqlite noneOf",
  "test/integration/BoundValues.test.ts › sqlite notOf",
  "test/integration/BoundValues.test.ts › sqlite notOfNone",
  "test/integration/BoundValues.test.ts › sqlite owners",
  "test/integration/BoundValues.test.ts › sqlite reads the rows its conditions name",
  "test/integration/BoundValues.test.ts › sqlite recent",
  "test/integration/BoundValues.test.ts › sqlite removeRevision",
  "test/integration/BoundValues.test.ts › sqlite unless",
  "test/integration/BoundValues.test.ts › sqlite view",
  "test/integration/ColumnConditions.test.ts › two conditions of one column (sqlite) b",
  "test/integration/ColumnConditions.test.ts › two conditions of one column (sqlite) d",
  "test/integration/ColumnConditions.test.ts › two conditions of one column (sqlite) n",
  "test/integration/ColumnConditions.test.ts › two conditions of one column (sqlite) t",
  "test/integration/ColumnConditions.test.ts › two conditions of one column (sqlite) u",
  "test/integration/InnerNames.test.ts › a column of a name the statements once used (sqlite) is read by a relation of a limit",
  "test/integration/InnerNames.test.ts › a column of a name the statements once used (sqlite) is written by a createMany that leaves the duplicates out",
  "test/integration/ListsInOr.test.ts › a list in an OR (sqlite) finds, updates and deletes by one of code",
  "test/integration/ListsInOr.test.ts › a list in an OR (sqlite) finds, updates and deletes by one of plain",
  "test/integration/ListsInOr.test.ts › a list in an OR (sqlite) finds, updates and deletes by one of n",
  "test/integration/ListsInOr.test.ts › a list in an OR (sqlite) finds, updates and deletes by one of day",
  "test/integration/ListsInOr.test.ts › a list in an OR (sqlite) finds, updates and deletes by one of at",
  "test/integration/ListsInOr.test.ts › a list in an OR (sqlite) finds the rows of a query, and of another table",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) either",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) eitherNot",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) eitherNumber",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) eitherPrice",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) eitherTime",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) byTime",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) byPrice",
  "test/integration/ListsInOr.test.ts › a list of a condition written as text (sqlite) code IN (?)",
  "test/integration/ListsInOr.test.ts › a list of a condition written as text (sqlite) id > 1 AND code IN (?)",
  "test/integration/ListsInOr.test.ts › a list of a condition written as text (sqlite) code <> ' or ' AND code IN (?)",
  "test/integration/ListsInOr.test.ts › a list of a condition written as text (sqlite) id = 4 OR code IN (?)",
  "test/integration/ListsInOr.test.ts › a list of a condition written as text (sqlite) code IN (?) AND id > 1",
  "test/integration/ListsInOr.test.ts › a list of a condition written as text (sqlite) (code IN (?))",
  "test/integration/ListsInOr.test.ts › a list of a condition written as text (sqlite) code IN (?) OR id = 4",
  "test/integration/ListsInOr.test.ts › a list in an OR (sqlite) sends a parameter for each value on MySQL, and one for the list elsewhere",
  "test/integration/ListsInOr.test.ts › a list in an OR (sqlite) finds the rows of key tuples",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) renameEither",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) removeEither",
  "test/integration/ListsInOr.test.ts › a list in an OR of generated code (sqlite) gives the rows of each side",
  "test/integration/ConnectionSettings.test.ts › the connections on sqlite a request waits for one no longer than the time that is set",
  "test/integration/ConnectionSettings.test.ts › the connections on sqlite a request waits for one no longer than the time that is set under a middleware",
  "test/integration/ConnectionSettings.test.ts › the connections on sqlite of the writer have the settings of the main configuration that writerConfig leaves out",
  "test/integration/ConnectionSettings.test.ts › the connections on sqlite of the writer have the settings of the main configuration that writerConfig leaves out under a middleware",
  "test/integration/ConnectionSettings.test.ts › the connections on sqlite requests at the same time use no more than the one that is set",
  "test/integration/ConnectionSettings.test.ts › the connections on sqlite requests at the same time use no more than the one that is set under a middleware",
  "test/integration/ConnectionSettings.test.ts › the logger on sqlite gets each statement, the end of each transaction, and each failure",
  "test/integration/DatetimeArrays.test.ts › sqlite",
  "test/integration/DeclaredTypeContract.test.ts › declared type === value type (#286) sqlite a text column REFUSES a value it cannot serialize (no silent {} in the row)",
  "test/integration/DeclaredTypeContract.test.ts › declared type === value type (#286) sqlite an integer keeps its exact value, and JSON needs a conversion at the boundary",
  "test/integration/DeclaredTypeContract.test.ts › declared type === value type (#286) sqlite every column reads back as the type its family declares",
  "test/integration/DeclaredTypeContract.test.ts › declared type === value type (#286) sqlite the DRIVER plane is unchanged by the family",
  "test/integration/DocumentedBehavior.test.ts › documented behavior ('sqlite') applies an unqualified filter column to updateMany and to a composite-key findById",
  "test/integration/DocumentedBehavior.test.ts › documented behavior ('sqlite') does not create, update or delete through a query-based model",
  "test/integration/DocumentedBehavior.test.ts › documented behavior ('sqlite') gives a computed value the type the database gives it",
  "test/integration/DocumentedBehavior.test.ts › documented behavior ('sqlite') keys a model that declares no primary key by its auto-increment id",
  "test/integration/DocumentedBehavior.test.ts › documented behavior ('sqlite') rounds a decimal in SQLite, which has no fixed-precision type, before it is read",
  "test/integration/DocumentedBehavior.test.ts › documented behavior ('sqlite') skips only a duplicate with onConflictIgnore: another violation of a constraint fails the create",
  "test/integration/EmptyOrConditions.test.ts › an or() with no condition left, on sqlite 'both of two'",
  "test/integration/EmptyOrConditions.test.ts › an or() with no condition left, on sqlite 'the first of two'",
  "test/integration/EmptyOrConditions.test.ts › an or() with no condition left, on sqlite 'the last two of three'",
  "test/integration/EmptyOrConditions.test.ts › an or() with no condition left, on sqlite 'the last two, after a column'",
  "test/integration/EmptyOrConditions.test.ts › an or() with no condition left, on sqlite 'the second of three'",
  "test/integration/EmptyOrConditions.test.ts › an or() with no condition left, on sqlite 'the second of two'",
  "test/integration/EmptyOrConditions.test.ts › an or() with no condition left, on sqlite 'the second, before a column'",
  "test/integration/EveryRowWrites.test.ts › every row of a table on sqlite fails as it is written for typescript, with every condition left out, and changes no row",
  "test/integration/EveryRowWrites.test.ts › every row of a table on sqlite is not generated for go",
  "test/integration/EveryRowWrites.test.ts › every row of a table on sqlite is not generated for php",
  "test/integration/EveryRowWrites.test.ts › every row of a table on sqlite is not generated for python",
  "test/integration/EveryRowWrites.test.ts › every row of a table on sqlite is not generated for rust",
  "test/integration/EveryRowWrites.test.ts › every row of a table on sqlite is not generated for typescript",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite create",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite createText",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite createTexts",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite updateText",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite castText",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite createIf",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite createMany",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite has the fields the caller gave, and no other",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite is read as it was written, and a null in one is no null of the column",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite update",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite updateInSlices",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite updateMany",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite updateManyGiven",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite updateSomeInSlices",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite updateTwo",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite upsert",
  "test/integration/JsonDocuments.test.ts › a JSON document that has fields its type does not, read on sqlite read",
  "test/integration/JsonDocuments.test.ts › a JSON document on sqlite word",
  "test/integration/LeftOutConditions.test.ts › sqlite delete fails with one that is SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite delete fails with two that are SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite delete fails with none at all, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite delete fails with an or() of SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite delete with returning fails with one that is SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite delete with returning fails with two that are SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite delete with returning fails with none at all, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite delete with returning fails with an or() of SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite update fails with one that is SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite update fails with two that are SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite update fails with none at all, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite update fails with an or() of SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite update with returning fails with one that is SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite update with returning fails with two that are SKIP, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite update with returning fails with none at all, and changes no row",
  "test/integration/LeftOutConditions.test.ts › sqlite update with returning fails with an or() of SKIP, and changes no row",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written 20,000 parents have their own children",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written 20,000 rows are written in one call",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written a list names 20,000 rows",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written author 1n has 50000 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written author 20001n has 0 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written author 2n has 999 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written author 3n has 1000 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written author 4n has 1001 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) as written author 5n has 1 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code 20,000 parents have their own children",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code 20,000 rows are written in one call",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code a list names 20,000 rows",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code author 1n has 50000 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code author 20001n has 0 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code author 2n has 999 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code author 3n has 1000 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code author 4n has 1001 posts",
  "test/integration/LargeVolume.test.ts › a large number of rows and of values (sqlite) the generated code author 5n has 1 posts",
  "test/integration/LostValues.test.ts › sqlite a time that is none fails, however it is written",
  "test/integration/LostValues.test.ts › sqlite an integer over 64 bits fails, however it is written",
  "test/integration/LostValues.test.ts › sqlite Infinity is written and found, or fails",
  "test/integration/LostValues.test.ts › sqlite -Infinity is written and found, or fails",
  "test/integration/LostValues.test.ts › sqlite a function is no value of a batch, of a list or of a key",
  "test/integration/LostValues.test.ts › sqlite a Symbol is no value of a batch, of a list or of a key",
  "test/integration/LostValues.test.ts › sqlite SKIP among the parameters of SQL written by hand fails before a middleware sees it",
  "test/integration/LostValues.test.ts › a text that has the mark of an integer, on sqlite is written as it is",
  "test/integration/LostValues.test.ts › a time that is none, on sqlite is no value of a condition, alone and in a list, and none of a write under a middleware",
  "test/integration/LostValues.test.ts › a key tuple with a list, on sqlite fails: a column of lists is no part of a key",
  "test/integration/ListLimit.test.ts › sqlite a few columns, and a key of two",
  "test/integration/ListLimit.test.ts › sqlite a list",
  "test/integration/ListLimit.test.ts › sqlite a value of no row",
  "test/integration/ListLimit.test.ts › sqlite a value twice",
  "test/integration/ListLimit.test.ts › sqlite is sent once more after a lost connection, as every read is",
  "test/integration/ListLimit.test.ts › sqlite more conditions",
  "test/integration/ListLimit.test.ts › sqlite none",
  "test/integration/ListLimit.test.ts › sqlite null in it",
  "test/integration/ListLimit.test.ts › sqlite one of several",
  "test/integration/ListLimit.test.ts › sqlite one value",
  "test/integration/ListLimit.test.ts › sqlite texts",
  "test/integration/ListLimit.test.ts › sqlite texts of one case",
  "test/integration/ListLimit.test.ts › sqlite the key",
  "test/integration/ListLimit.test.ts › sqlite the pages of one size are one text, and their offset its last parameter, through a middleware",
  "test/integration/ListLimit.test.ts › sqlite the pages of one size are one text, and their offset its last parameter, with no middleware",
  "test/integration/ListLimit.test.ts › sqlite the values it is not",
  "test/integration/ListLimit.test.ts › sqlite two lists",
  "test/integration/MultiDB.test.ts › createDBBase() Global DBModel isolation should not affect global DBModel writer state",
  "test/integration/MultiDB.test.ts › createDBBase() Independent withWriter() Contexts should have independent inWriterContext() state",
  "test/integration/MultiDB.test.ts › createDBBase() Independent withWriter() Contexts should have nested withWriter work independently",
  "test/integration/MultiDB.test.ts › createDBBase() createDBBase() returns proper class structure should have independent instances",
  "test/integration/MultiDB.test.ts › createDBBase() createDBBase() returns proper class structure should return a class that extends DBModel",
  "test/integration/ColumnRequirements.test.ts › conditions that can all be left out, on sqlite a NULL in a column that can hold one is null",
  "test/integration/ColumnRequirements.test.ts › conditions that can all be left out, on sqlite a read with every condition left out has no WHERE and gives all the rows",
  "test/integration/ColumnRequirements.test.ts › conditions that can all be left out, on sqlite counted",
  "test/integration/ColumnRequirements.test.ts › conditions that can all be left out, on sqlite found",
  "test/integration/ColumnRequirements.test.ts › conditions that can all be left out, on sqlite one",
  "test/integration/ColumnRequirements.test.ts › columns declared to hold no null, on sqlite dones",
  "test/integration/ColumnRequirements.test.ts › columns declared to hold no null, on sqlite sizes",
  "test/integration/ColumnRequirements.test.ts › columns declared to hold no null, on sqlite the failure of a NULL in one names the column",
  "test/integration/ColumnRequirements.test.ts › columns declared to hold no null, on sqlite title",
  "test/integration/ColumnRequirements.test.ts › columns declared to hold no null, on sqlite titles",
  "test/integration/ColumnRequirements.test.ts › columns declared to hold no null, on sqlite withParent",
  "test/integration/ColumnRequirements.test.ts › a column the table does not have, on sqlite is a field of undefined in a row of a relation, which JSON leaves out",
  "test/integration/ColumnRequirements.test.ts › a column the table does not have, on sqlite withMore",
  "test/integration/ConnectionRequirements.test.ts › the configured connection, on sqlite a relation is as it is now when it is read again",
  "test/integration/ConnectionRequirements.test.ts › a connection of the application, on sqlite runs a read, a write and a transaction, and is left open and with its settings",
  "test/integration/ConnectionRequirements.test.ts › the configured connection, on sqlite a row that is gone is null when it is read again",
  "test/integration/ConnectionRequirements.test.ts › the configured connection, on sqlite with rollbackOnly none of the writes is kept, and the value of the function is returned",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite create",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite upsert",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite createMany",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite update",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite updateMany",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite on",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite at",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite since",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite sinceByModel",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite asText",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite between",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite among",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite constant",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite is written and found as the day and the time it is",
  "test/integration/DateColumns.test.ts › a day and a Date in Asia/Tokyo sqlite is no Date for a column of days",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite create",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite upsert",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite createMany",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite update",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite updateMany",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite on",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite at",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite since",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite sinceByModel",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite asText",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite between",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite among",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite constant",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite is written and found as the day and the time it is",
  "test/integration/DateColumns.test.ts › a day and a Date in America/New_York sqlite is no Date for a column of days",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite find: the condition of the hook applies",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite find with parts left out: the condition of the hook applies",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite findOne: the condition of the hook applies",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite count: the condition of the hook applies",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite update: a row the condition of the hook leaves out is not written",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite update: a row the condition of the hook has is written",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite delete: a row the condition of the hook leaves out stays",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite delete of a list: the condition of the hook applies to each row",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a relation: the find hook of its model does not reach its read, and the filter of its model does",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a relation: the query hook narrows its read",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite find: a condition with an OR stays inside the ones of the method",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite find with parts left in: a condition with an OR stays inside them",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite count: a condition with an OR stays inside the ones of the method",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite update: a condition with an OR stays inside the ones of the method",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite delete: a condition with an OR stays inside the ones of the method",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite delete of a list: a condition with an OR stays inside it",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite find: a hook that does not go on sends nothing",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite find: a hook that fails sends nothing",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite update: a hook that does not go on writes nothing",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite create: a hook that fails writes nothing",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite delete: a hook that fails removes nothing",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a statement: a hook that does not go on sends nothing",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a statement: a hook that fails sends nothing",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite create: the value the hook sets is the one written",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite createMany: the value the hook sets is the one written in each row",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite update: the value the hook sets is the one written",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite updateMany: the value the hook sets is the one written in each row",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite find: the rows the hook gives are the result",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a statement: the rows the hook gives are the result",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite two hooks: the one registered first is the outermost, and what it does not let through does not reach the other",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite two hooks: the one registered last is the nearest to the statement",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a hook taken off alone does not run, and the other does",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite no hook runs when all are taken off",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a hook of the statements taken off does not run",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a hook registered in another request does not run",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a hook of the statements registered in another request does not run",
  "test/integration/HooksCorpus.test.ts › the hooks of a middleware on sqlite a hook of the statements sees each one of a transaction, with its parameters",
  "test/integration/NullConditions.test.ts › a column declared to hold no null, on sqlite fails where the generated code reads a NULL in it",
  "test/integration/NullConditions.test.ts › a column declared to hold no null, on sqlite field",
  "test/integration/NullConditions.test.ts › a column declared to hold no null, on sqlite related",
  "test/integration/NullConditions.test.ts › a column declared to hold no null, on sqlite rows",
  "test/integration/NullConditions.test.ts › sqlite asserted",
  "test/integration/NullConditions.test.ts › sqlite bound",
  "test/integration/NullConditions.test.ts › sqlite byArgument",
  "test/integration/NullConditions.test.ts › sqlite byChoice",
  "test/integration/NullConditions.test.ts › sqlite byConst",
  "test/integration/NullConditions.test.ts › sqlite byField",
  "test/integration/NullConditions.test.ts › sqlite byFieldOrNull",
  "test/integration/NullConditions.test.ts › sqlite byObject",
  "test/integration/NullConditions.test.ts › sqlite byOptional",
  "test/integration/NullConditions.test.ts › sqlite byRelation",
  "test/integration/NullConditions.test.ts › sqlite chosen",
  "test/integration/NullConditions.test.ts › sqlite computed",
  "test/integration/NullConditions.test.ts › sqlite finds the rows that hold null",
  "test/integration/NullConditions.test.ts › sqlite inOr",
  "test/integration/NullConditions.test.ts › sqlite inSubquery",
  "test/integration/NullConditions.test.ts › sqlite leftOut",
  "test/integration/NullConditions.test.ts › sqlite noneThere",
  "test/integration/NullConditions.test.ts › sqlite remove",
  "test/integration/NullConditions.test.ts › sqlite rewrite",
  "test/integration/NullConditions.test.ts › sqlite skipped",
  "test/integration/OutsideValues.test.ts › a value read from outside the method on sqlite is the one of the call, of a find, an update and a delete",
  "test/integration/OutsideValues.test.ts › a value read from outside the method on sqlite is the one of the call, in the query of a model",
  "test/integration/Postgres.test.ts › DBModel advanced operations on postgres Error handling should throw error when reloading without primary key",
  "test/integration/QueryModelRows.test.ts › a generated method of a query model and DBModel on sqlite give the same rows",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: the list of a column",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: one ?",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: one ? for a text",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: one ? for a time",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: a condition written as a string",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: a column with the name of its table",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: NOT IN (?)",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: BETWEEN ? AND ?",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: a value of the sql",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: one of two values of the sql",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: or()",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: exists()",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite is what the column is compared with: the list of an array column",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite is what the column is compared with: one ? for an array column",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite is what the column is compared with: a condition on an array column written as a string",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite is what the column is compared with: an array column with the name of its table",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite is what the column is compared with: an array column and another one",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails for a column of a joined table: a composite key",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails for a column of a joined table: a value beside a column with its table",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails for a column of a joined table: a value of or()",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails for a column of a joined table: a value of the sql",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails for a column of a joined table: a value of two",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails for a column of a joined table: dbIn()",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails for a column of a joined table: one ?",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails for a column of a joined table: the list of a column",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: NOT IN (?)",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: a composite key",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: a value of the sql",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: dbCast() of another operator",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: dbIn()",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: dbIn() in notExists()",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: notInSubquery()",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: one ?",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: one of two values of the sql",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: the list of a column",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row, for an object: the value of a column",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: a composite key",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite fails, and deletes no row: a composite key of one row",
  "test/integration/NestedLists.test.ts › a list among the values of a condition on sqlite is what an operator of JSON takes on PostgreSQL, and nothing a JSON column is compared with",
  "test/integration/QueryModelRelation.test.ts › buildSelectSQL puts the QUERY beside a custom CTE, once",
  "test/integration/QueryModelRelation.test.ts › sqlite buildSelectSQL of a QUERY model reads the QUERY",
  "test/integration/QueryModelRelation.test.ts › sqlite the first rows of each parent, for a QUERY named as no table",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §CRUD — createMany returning + updateMany (keyColumns) returning + delete returning",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Column Decorators — @column.date() reads a DATE as a YYYY-MM-DD string; @column.datetime() reads a TIMESTAMP",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Column Decorators — the declared read contract holds live (string→string, number→number, boolean→boolean, datetime column)",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Date Utility Functions — formatLocalDate / formatUTCDate return YYYY-MM-DD",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Middleware — execute middleware sees EVERY SQL statement through the decorator API",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Middleware — method-level find hook with per-request state (getCurrentContext)",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Model Options — order / filter / select defaults are applied by find()",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §OR Conditions and ORDER BY — User.or(...) + { order }",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Query Limits — findHardLimit throws LimitExceededError with limit/actualCount",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Query Limits — per-relation hardLimit override throws; hardLimit:null disables",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Query-Based Models — static QUERY becomes a CTE; find() applies extra conditions",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Quick Start / §CRUD — create/update/delete/find/findOne + returning PkeyResult + findById",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Relations — composite-key belongsTo resolves",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Relations — hasMany / belongsTo / hasOne lazy loading through the decorator API",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Relations — per-parent limit (top-N per group) via the limit option",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §SKIP — update excludes column, createMany applies DEFAULT, updateMany retains existing",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Subquery Conditions — inSubquery / composite / notIn / correlated parentRef / exists / notExists (+documented SQL)",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Transactions — basic / with-return-value / rollbackOnly / retry option",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Transactions — the body READS ITS OWN WRITES, so a dependent write can use that id (the procedural shape: precondition, parent→child ref and short-circuit written BY HAND)",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Transactions — the tx body runs on ONE transactional connection (writes are atomic; a mid-tx failure rolls BOTH back)",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Transparent N+1 Prevention — user.posts inside a loop batch-loads (2 queries, not N+1)",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Type-Safe Conditions — tuple / sql`` operators (>, BETWEEN, LIKE, IN (?), IS NULL) run live",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §Upsert — onConflictIgnore, onConflictUpdate, and composite unique key",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite README §findById — single, multiple, and composite PK",
  "test/integration/ReadmeConformance.test.ts › README conformance — sqlite setConfig — a configured connection carries the session values (SHOW VARIABLES / SHOW / PRAGMA)",
  "test/integration/RelationKeys.test.ts › a relation of a text that is written in another way sqlite: any number of rows with one key is one row of the statement that asks for it",
  "test/integration/RelationKeys.test.ts › relation columns and table names sqlite a model that names its table with an alias or a schema loads relations",
  "test/integration/RelationKeys.test.ts › relation columns and table names sqlite a key two parents have, in one as a number and in the other as a bigint, reads its children once",
  "test/integration/RelationKeys.test.ts › relation columns and table names sqlite a related row has the columns of a find() of its model",
  "test/integration/RelationKeys.test.ts › relation columns and table names sqlite findById() of several keys returns what find() returns",
  "test/integration/RelationKeys.test.ts › a list of tuples sqlite find() fails on a tuple that does not hold a value of each column, and on a SKIP in it",
  "test/integration/RelationKeys.test.ts › a list of tuples sqlite delete() fails on a tuple that does not hold a value of each column, and on a SKIP in it",
  "test/integration/RelationKeys.test.ts › a relation from a number key to a text column fails on sqlite, and reads no row of another type",
  "test/integration/RequestRequirements.test.ts › a request on sqlite the writer one request used does not take the reads of another at the same time",
  "test/integration/RequestRequirements.test.ts › a request on sqlite the relations, the transactions and raw SQL of a request use one connection",
  "test/integration/RequestRequirements.test.ts › a request on sqlite SQL outside a request is an error; a transaction, and a read sent to the writer, are requests of their own",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a connection failure at the COMMIT is not tried again",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a connection failure on the connection an application gives a transaction is not tried again",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a transaction runs again the times that are set",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a duplicate key is not tried again",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a statement started while a transaction is open runs after it, and is no part of it",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a write, and the reads of what it wrote, go to the writer in the transaction",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a failure the function handled before its own /* app */ COMMIT: it is told that nothing was saved",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a failure the function handled before its own COMMIT: it is told that nothing was saved",
  "test/integration/RequestRequirements.test.ts › a request on sqlite after a ROLLBACK of its own the function writes in no transaction but the next one",
  "test/integration/RequestRequirements.test.ts › a request on sqlite after a COMMIT of its own the function writes in no transaction but the next one",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a rollback to a savepoint of its own leaves the transaction open",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a function that saved its writes with a COMMIT with comments is not run again",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a function that saved its writes with COMMIT is not run again",
  "test/integration/RequestRequirements.test.ts › a request on sqlite SQL written by hand runs as a part of the transaction it is in",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a rollback in one database leaves the writes of the other",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a write outside a transaction fails and sends nothing",
  "test/integration/RequestRequirements.test.ts › a request on sqlite raw SQL reaches the reader when it has the form of a read, and the writer when it may write",
  "test/integration/RequestRequirements.test.ts › a request on sqlite after a read sent to the writer the reads of the request go to the writer",
  "test/integration/RequestRequirements.test.ts › a request on sqlite after a transaction the reads of the request go to the writer",
  "test/integration/RequestRequirements.test.ts › a request on sqlite after raw SQL that may write the reads of the request go to the writer",
  "test/integration/RequestRequirements.test.ts › a request on sqlite another connection sees the rows of a transaction from its commit on",
  "test/integration/RequestRequirements.test.ts › a request on sqlite the reads outside a transaction go on while columns are added and dropped",
  "test/integration/RequestRequirements.test.ts › a request on sqlite the reads in a transaction go on while columns are added and dropped",
  "test/integration/RequestRequirements.test.ts › a request on sqlite the writes of an inner transaction go when the outer one fails",
  "test/integration/RequestRequirements.test.ts › a request on sqlite the statements of a request use one connection",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a row changed by another connection has the new values after it is read again",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a database the request does not use is not opened",
  "test/integration/RequestRequirements.test.ts › a request on sqlite the connection of a request is free after its end, by success or failure",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a transaction runs on the connection an application gives it, and leaves it open",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a request of a web server is a request of its own, with no line added",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a relation to a model of another database gives its rows",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a relation to a table of another schema gives its rows",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a relation that fails does so for each use that waited, and the next use reads it again",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a request that reads while the transaction of another is open waits for its end, and sees nothing it rolled back",
  "test/integration/RequestRequirements.test.ts › a request on sqlite the statement a hook and the logger are given is the one the client gets",
  "test/integration/TransactionEnd.test.ts › the end of a transaction on sqlite a statement after the end fails, and is not sent",
  "test/integration/TransactionEnd.test.ts › the end of a transaction on sqlite a COMMIT that a middleware does not pass on is no success",
  "test/integration/Scopes.test.ts › a base of createDBBase() has transactions of its own",
  "test/integration/Scopes.test.ts › a base of createDBBase() is named by its variable in the other languages",
  "test/integration/Scopes.test.ts › a base of createDBBase() log",
  "test/integration/Scopes.test.ts › sqlite addAll",
  "test/integration/Scopes.test.ts › sqlite renameAll",
  "test/integration/Scopes.test.ts › sqlite add",
  "test/integration/Scopes.test.ts › sqlite addAndRead",
  "test/integration/Scopes.test.ts › sqlite between",
  "test/integration/Scopes.test.ts › sqlite commits, undoes and fails as written",
  "test/integration/Scopes.test.ts › sqlite failing",
  "test/integration/Scopes.test.ts › sqlite fill",
  "test/integration/Scopes.test.ts › sqlite fresh",
  "test/integration/Scopes.test.ts › sqlite move",
  "test/integration/Scopes.test.ts › sqlite nested",
  "test/integration/Scopes.test.ts › sqlite preview",
  "test/integration/Scopes.test.ts › sqlite rename",
  "test/integration/Scopes.test.ts › sqlite withAccounts",
  "test/integration/Scopes.test.ts › sqlite writeInWriter",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite find",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite readFirst",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite limited",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite findOne",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite findById",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite withPosts",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite withNarrow",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite keyedSelect",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite missing",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite star",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite alias",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite queried",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite view",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite joined",
  "test/integration/SelectShapes.test.ts › the expressions of a select, on sqlite upperAsName",
  "test/integration/SelectShapes.test.ts › the expressions of a select, on sqlite upperAsOther",
  "test/integration/SelectShapes.test.ts › the expressions of a select, on sqlite upperCaseAlias",
  "test/integration/SelectShapes.test.ts › the expressions of a select, on sqlite coalesce",
  "test/integration/SelectShapes.test.ts › the expressions of a select, on sqlite distinct",
  "test/integration/SelectShapes.test.ts › the expressions of a select, on sqlite tableStar",
  "test/integration/SelectShapes.test.ts › the expressions of a select, on sqlite counted",
  "test/integration/SelectShapes.test.ts › columns added and dropped while the connections stay, on sqlite find",
  "test/integration/SelectShapes.test.ts › columns added and dropped while the connections stay, on sqlite reads each column by its name",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite is written as SQL where it is a value of its own",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite names the row by what it gives as a key of findById",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite fails as a fragment of sql given as a key of findById",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite names the row by what it gives as a key of two columns of findById",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite fails as a fragment of sql given as a value or a key of a write",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite keeps a fragment written inside an sql condition",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite is written as SQL into a JSON column by every write, without a middleware",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite is written as SQL into a JSON column by every write, with a middleware",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite stores a plain object of the shape of an SQL value as its JSON",
  "test/integration/SqlAsValue.test.ts › SQL given as a value on sqlite fails as a key of updateMany",
  "test/integration/SelectShapes.test.ts › a select without the key of a relation the caller reads, on sqlite childKeyUnread",
  "test/integration/SelectShapes.test.ts › a select without the key of a relation the caller reads, on sqlite parentKeyUnread",
  "test/integration/SelectShapes.test.ts › a select without the key of a relation the caller reads, on sqlite gives what DBModel gives",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite without a middleware updateMany of a list for a column of numbers fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite without a middleware createMany of a list for a column of numbers fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite without a middleware updateMany of a list for one column of a key fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite without a middleware updateMany of a list for the other column of a key, in one row fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite without a middleware updateMany of a list of values, in one row fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite without a middleware createMany of rows of other columns, a list for a key fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite without a middleware findById of a list for a column of a key of two columns fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite without a middleware writes an array column and a JSON column as given",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite with a middleware updateMany of a list for a column of numbers fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite with a middleware createMany of a list for a column of numbers fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite with a middleware updateMany of a list for one column of a key fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite with a middleware updateMany of a list for the other column of a key, in one row fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite with a middleware updateMany of a list of values, in one row fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite with a middleware createMany of rows of other columns, a list for a key fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite with a middleware findById of a list for a column of a key of two columns fails, names the column, and changes no row",
  "test/integration/ListValuesWrites.test.ts › a list in place of one value of a key or a write on sqlite with a middleware writes an array column and a JSON column as given",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite on its own, a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite inside or(), a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in inSubquery(), a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in notInSubquery(), a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in exists(), a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in notExists(), a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in a subquery inside or(), a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite beside a condition that stays in inSubquery(), a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite beside a condition that stays in a subquery, a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite as every condition of exists(), a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite as every condition of notExists(), with one user, a read leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite on its own, an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite inside or(), an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in inSubquery(), an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in notInSubquery(), an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in exists(), an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in notExists(), an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in a subquery inside or(), an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite beside a condition that stays in inSubquery(), an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite beside a condition that stays in a subquery, an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite as every condition of exists(), an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite as every condition of notExists(), with one user, an update leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite on its own, a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite inside or(), a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in inSubquery(), a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in notInSubquery(), a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in exists(), a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in notExists(), a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in a subquery inside or(), a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite beside a condition that stays in inSubquery(), a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite beside a condition that stays in a subquery, a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite as every condition of exists(), a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite as every condition of notExists(), with one user, a delete leaves the condition out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite on a query-based model, the condition is left out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite in the where of a relation, the condition is left out",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a value of sql`` is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a bound of BETWEEN is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite an item of a list in sql`` is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite an item of a list is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a value of a composite key is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a key of a list of composite keys is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite an item of a list in a subquery is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite an item of dbIn() is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite the value of dbCast() is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a param of dbDynamic() is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite an item of the list of a text condition is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a key of findById() is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a param of query() is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a param of withQuery() is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite a param of execute() is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite an item of an array column that is written is refused, and no row changes",
  "test/integration/SkipPlaces.test.ts › SKIP on sqlite an item of a list in a delete is refused, and no row changes",
  "test/integration/SkipPattern.test.ts › Array (JSON) Pattern - SQLite should create and retrieve array data stored as JSON",
  "test/integration/SkipPattern.test.ts › Array (JSON) Pattern - SQLite should createMany with array data",
  "test/integration/SkipPattern.test.ts › Array (JSON) Pattern - SQLite should handle empty arrays",
  "test/integration/SkipPattern.test.ts › Array (JSON) Pattern - SQLite should handle null arrays",
  "test/integration/SkipPattern.test.ts › SKIP Pattern - SQLite Single create with SKIP should exclude SKIPped columns in single create (uses DB DEFAULT)",
  "test/integration/SkipPattern.test.ts › SKIP Pattern - SQLite createMany with SKIP (grouped INSERT) should handle different SKIP patterns",
  "test/integration/SkipPattern.test.ts › SKIP Pattern - SQLite updateMany with SKIP should handle multiple columns SKIPped in different rows",
  "test/integration/SkipPattern.test.ts › SKIP Pattern - SQLite updateMany with SKIP should handle null values distinct from SKIP",
  "test/integration/SkipPattern.test.ts › SKIP Pattern - SQLite updateMany with SKIP should retain existing value when column is SKIPped using batch",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite inTagged",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite notInTagged",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite withTag",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite taggedOrNot",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite numbered",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite updateTaggedOrNot",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite anyTag",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite untagged",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite twoSubqueries",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite updateTagged",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite deleteUntagged",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite count",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite create",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite createInSlices",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite createMany",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite createManyQuietly",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite createManyWithIds",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite createQuietly",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite createTwo",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite createWithId",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite delete",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite find",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite ignoreMany",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite ignored",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite update",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite updateMany",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite updateQuietly",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite updateWhere",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite upsertAll",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite upsertInSlices",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite upsertMany",
  "test/integration/SkippedValues.test.ts › what is left out on sqlite upsertSome",
  "test/integration/TextKeys.test.ts › text() columns (sqlite) as written a batch writes its values, to the rows of its keys",
  "test/integration/TextKeys.test.ts › text() columns (sqlite) as written a list names its rows",
  "test/integration/TextKeys.test.ts › text() columns (sqlite) as written a relation finds the rows of its key",
  "test/integration/TextKeys.test.ts › text() columns (sqlite) the generated code a batch writes its values, to the rows of its keys",
  "test/integration/TextKeys.test.ts › text() columns (sqlite) the generated code a list names its rows",
  "test/integration/TextKeys.test.ts › text() columns (sqlite) the generated code a relation finds the rows of its key",
  "test/integration/TransactionControlHooks.test.ts › a transaction whose statement a hook does not simply pass on (sqlite) DBModel: every act of the hook on every statement",
  "test/integration/TransactionControlHooks.test.ts › a transaction whose statement a hook does not simply pass on (sqlite) generated code: every act of the hook on every statement",
  "test/integration/TransactionRolledBack.test.ts › sqlite: the failure of a statement ended the transaction fails, does not send the statements after it, and saves nothing",
  "test/integration/ResultTypes.test.ts › a relation, a key and a computed column have an ordinary type on sqlite",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: the value of a column",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: the list of a column",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: the value of a ?",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: the list of a ?",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: a value of BETWEEN ? AND ?",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: a list in the sql",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: the list of dbIn()",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: the value of dbCast()",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: a composite key",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails in a condition, and deletes no row: a column of an sql",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails, and writes no row: create",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails, and writes no row: createMany",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails, and writes no row: update",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails, and writes no row: updateMany",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails, and writes no row: the key of updateMany",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite fails, and writes no row: findById",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite is SQL in an sql",
  "test/integration/SqlFragmentValues.test.ts › an sql fragment as a value on sqlite is not what has its members only",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the list of a column: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a list of nothing else: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a value with parameters, and a condition after it: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a value with a cast: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the value of a cast in a list: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the value of a cast: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a column whose values are cast: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a column of numbers: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the list for IN (?): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the list for NOT IN (?): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the list in the sql of IN: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the list in the sql of NOT IN: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false one value in the sql of NOT IN: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false one value in the sql: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the values for BETWEEN ? AND ?: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false the values in the sql of BETWEEN: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a composite key: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a list in or(): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a list in exists(): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a list in notInSubquery(): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false of the members of an SQL value, an object in a list is no SQL",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false an empty dbIn() is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false dbIn() is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a cast of an empty dbIn() is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a cast of a list is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a composite key is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: false a condition on a subquery is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the list of a column: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a list of nothing else: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a value with parameters, and a condition after it: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a value with a cast: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the value of a cast in a list: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the value of a cast: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a column whose values are cast: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a column of numbers: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the list for IN (?): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the list for NOT IN (?): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the list in the sql of IN: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the list in the sql of NOT IN: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true one value in the sql of NOT IN: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true one value in the sql: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the values for BETWEEN ? AND ?: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true the values in the sql of BETWEEN: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a composite key: the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a list in or(): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a list in exists(): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a list in notInSubquery(): the rows found, changed and deleted",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true of the members of an SQL value, an object in a list is no SQL",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true an empty dbIn() is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true dbIn() is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a cast of an empty dbIn() is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a cast of a list is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a composite key is no one value: the condition fails, and deletes no row",
  "test/integration/SqlInLists.test.ts › an SQL value in a list on sqlite, with a middleware: true a condition on a subquery is no one value: the condition fails, and deletes no row",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: false is SQL as a key of findById",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: false as a key of updateMany that gives the keys is among them, or fails",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: false as a key of updateMany names its row, or fails",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: false as a value of updateMany is written as SQL",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: false is written as SQL by create, createMany and update",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: false is written as SQL to a JSON column",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: false of the members of an SQL value, an object is a JSON value and no SQL",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: false of the members of an SQL value, a parsed JSON text is a JSON value and no SQL",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: true is SQL as a key of findById",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: true as a key of updateMany that gives the keys is among them, or fails",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: true as a key of updateMany names its row, or fails",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: true as a value of updateMany is written as SQL",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: true is written as SQL by create, createMany and update",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: true is written as SQL to a JSON column",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: true of the members of an SQL value, an object is a JSON value and no SQL",
  "test/integration/SqlValuesWritten.test.ts › an SQL value written on sqlite, with a middleware: true of the members of an SQL value, a parsed JSON text is a JSON value and no SQL",
  "test/integration/UndefinedValues.test.ts › sqlite an updateMany row without its key is refused, whether undefined or SKIP",
  "test/integration/UndefinedValues.test.ts › sqlite create and createMany give the column its default",
  "test/integration/UndefinedValues.test.ts › sqlite update and updateMany keep what the column holds",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) are what findById takes",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) create",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) createMany",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) gives each as a read of its column gives it",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) read",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) remove",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) rename",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) update",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) updateKept",
  "test/integration/WaysOfWriting.test.ts › the keys a write gives back (sqlite) updateMany",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) byCode",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) byCodes",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) byId",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) given",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) givenByKey",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) givenMany",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) givenManyOrIgnore",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) givenOrIgnore",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) givenThenRead",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) idOrLeftOut",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) idOrMade",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) made",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) madeMany",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) madeOrIgnore",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) madeThenRead",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) orIgnore",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) own",
  "test/integration/WaysOfWriting.test.ts › the keys of the rows a write creates (sqlite) ownMany",
  "test/integration/WaysOfWriting.test.ts › the order of a relation (sqlite) puts the NULLs where it says",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) ascFirst",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) ascLast",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) byNumbers",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) byText",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) byUuids",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) compares a Date as the column stores it",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) constants",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) createdNow",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) descFirst",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) descLast",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) either",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) gives the rows it names",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) inRange",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) increment",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) listBeside",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) listInQuery",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) listLeftOut",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) listLeftOutBeside",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) nulls",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) renamed",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) removed",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) special",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) takes the conditions and the values a builder gives",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) touched",
  "test/integration/WaysOfWriting.test.ts › the ways of writing (sqlite) writes the time of the database in every write",
  "test/integration/WaysOfWriting.test.ts › what the types refuse is refused when it is compiled",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) created",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) updated",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) createdMany",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) updatedMany",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) found",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) foundBy",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) within",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) twoCreates",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) createAndRemove",
  "test/integration/WaysOfWriting.test.ts › a column written twice, and two lists (sqlite) ofTwoLists",
  "test/integration/WaysOfWriting.test.ts › keys of several columns in a condition (sqlite) found",
  "test/integration/WaysOfWriting.test.ts › keys of several columns in a condition (sqlite) foundByMixed",
  "test/integration/WaysOfWriting.test.ts › keys of several columns in a condition (sqlite) foundByRows",
  "test/integration/WaysOfWriting.test.ts › keys of several columns in a condition (sqlite) foundByMixedRows",
  "test/integration/WaysOfWriting.test.ts › keys of several columns in a condition (sqlite) foundByConstants",
  "test/integration/WaysOfWriting.test.ts › keys of several columns in a condition (sqlite) removed",
  "test/integration/WaysOfWriting.test.ts › keys of several columns in a condition (sqlite) updated",
  "test/integration/WaysOfWriting.test.ts › keys of several columns in a condition (sqlite) either",
  "test/integration/WaysOfWriting.test.ts › values given a type, and arguments of any name (sqlite) byUuid",
  "test/integration/WaysOfWriting.test.ts › values given a type, and arguments of any name (sqlite) byUuids",
  "test/integration/WaysOfWriting.test.ts › values given a type, and arguments of any name (sqlite) byCast",
  "test/integration/WaysOfWriting.test.ts › values given a type, and arguments of any name (sqlite) byCasts",
  "test/integration/WaysOfWriting.test.ts › values given a type, and arguments of any name (sqlite) byConstants",
  "test/integration/WaysOfWriting.test.ts › values given a type, and arguments of any name (sqlite) written",
  "test/integration/WaysOfWriting.test.ts › values given a type, and arguments of any name (sqlite) named",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a transaction() after a BEGIN of the application is not begun, and that transaction stays (with a hook: false)",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a transaction() after a BEGIN of the application is not begun, and that transaction stays (with a hook: true)",
  "test/integration/TupleListElement.test.ts › a list as an element of a tuple on sqlite one tuple names no row",
  "test/integration/TupleListElement.test.ts › a list as an element of a tuple on sqlite one tuple with a null names no row",
  "test/integration/TupleListElement.test.ts › a list as an element of a tuple on sqlite two tuples names no row",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite byIdJoined",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite byIdsWithPosts",
  "test/integration/SelectShapes.test.ts › reads where the table and the declaration differ, on sqlite joinedIds",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a connection of another database is not one for a transaction (with a hook: false)",
  "test/integration/RequestRequirements.test.ts › a request on sqlite a connection of another database is not one for a transaction (with a hook: true)",
  "test/integration/ValueKeys.test.ts › values as keys and as batch rows sqlite: findById() takes the day of a date key",
];

// @implements CI-1
const configText = readFileSync(join(ROOT, 'vitest.config.ts'), 'utf8');
// @implements CI-1
const configInclude = CONFIG_INCLUDE.exec(configText)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
// @implements CI-1
if (configInclude !== INCLUDE) {
  console.error(
    `\n❌ vitest.config.ts's \`include\` is ${configInclude === undefined ? 'not where this gate looks for it' : JSON.stringify(configInclude)}, and this gate requires exactly ${JSON.stringify(INCLUDE)}.\n` +
      `      The two are stated separately on purpose — this gate globs its own pattern against the\n` +
      `      filesystem, so a narrowed config is caught by files reporting no test. They must still\n` +
      `      AGREE: a config that runs MORE than this pattern runs files nothing here asks about.`,
  );
  process.exit(1);
}

/** Every test file the tree holds, as a repository-relative POSIX path. */
// @implements CI-1
const allFiles = new Set(globSync(INCLUDE, { cwd: ROOT }).map((p) => p.split(sep).join('/')).sort());

// @implements CI-1
assertGatesOpen('TypeScript');

// Each matrix job owns a disjoint slice of the same sorted tree. Use that slice again for
// the negative control, keeping the manifest checks against the whole checkout.
// @implements CI-1
const count = Number(process.env.TS_SHARDS ?? 1);
const index = Number(process.env.TS_SHARD ?? 0);
delete process.env.TS_SHARD;
delete process.env.TS_SHARDS;
if (!Number.isInteger(count) || !Number.isInteger(index) || index < 0 || index >= count) throw new Error('Invalid TypeScript shard');
const inTree = new Set([...allFiles].filter((_, i) => i % count === index));
if (!inTree.size) throw new Error('Empty TypeScript shard');
const integration = [...inTree].filter((file) => file.startsWith('test/integration/'));
const liveCount = LIVE_FILES.filter((f) => inTree.has(f)).length;
const offline = OFFLINE_TESTS.filter((key) => {
  const file = key.split(' › ')[0];
  return inTree.has(file) || !allFiles.has(file);
});

/** Where to keep a copy of vitest's report, when asked. The tests do not inherit it: one that runs a gate would write over it. */
// @implements CI-1
const reportCopy = process.env.TS_RESULTS;
// @implements CI-1
delete process.env.TS_RESULTS;

// @implements CI-1
const out = join(mkdtempSync(join(tmpdir(), 'litedbmodel-vitest-')), 'vitest.json');
// @implements CI-1
const label = 'vitest run';
// The `default` reporter rides along so a CI log has the progress of a suite that takes minutes;
// `--outputFile.json` is how vitest routes a file for ONE of several reporters.
// @implements CI-1
const run = mustHaveStarted(
  await runOwned(join(ROOT, 'node_modules', '.bin', 'vitest'), ['run', ...(count === 1 ? [] : [...inTree]), '--reporter=default', '--reporter=json', `--outputFile.json=${out}`], {
    cwd: ROOT,
    stdout: 'inherit',
  }),
  label,
);

// @implements CI-1
const problems = [];
// @implements CI-1
if (!existsSync(out)) {
  problems.push(`vitest wrote no json report — the run never got as far as collecting. (exit ${run.exit})`);
  report(problems, '');
}

// @implements CI-1
const json = JSON.parse(readFileSync(out, 'utf8'));
// The copy names each file from the root of the repository, wherever the suite ran.
// @implements CI-1
if (reportCopy) writeFileSync(reportCopy, readFileSync(out, 'utf8').replaceAll(`${ROOT}${sep}`, ''));
/** file (repository-relative) → its assertion results. */
// @implements CI-1
const reported = new Map(
  json.testResults.map((f) => [relative(ROOT, f.name).split(sep).join('/'), f.assertionResults ?? []]),
);
// @implements CI-1
const results = [...reported].flatMap(([file, rs]) => rs.map((r) => ({ file, ...r })));
// @implements CI-1
const withStatus = (...statuses) => results.filter((r) => statuses.includes(r.status));
// @implements CI-1
const [failed, skipped] = [withStatus('failed'), withStatus('skipped', 'pending', 'todo')];
// @implements CI-1
const named = (rows) => rows.map((r) => `      ${r.file} › ${r.fullName || r.title}`).join('\n');
// @implements CI-1
const list = (names) => names.map((n) => `      ${n}`).join('\n');

// @implements CI-1
const silent = [...inTree].filter((f) => (reported.get(f) ?? []).length === 0);
// @implements CI-1
const unglobbed = [...reported.keys()].filter((f) => !inTree.has(f)).sort();
// @implements CI-1
const liveGone = LIVE_FILES.filter((f) => !allFiles.has(f));
/**
 * A file under test/integration in NEITHER LIVE_FILES nor OFFLINE_FILES. ONE predicate, because it is
 * one condition: such a file is both unprotected against silent deletion AND unclassified for phase 2,
 * and stating it twice let two messages drift apart while asking the identical question.
 */
// @implements CI-1
const unclassified = [...inTree].filter(
  (f) => f.startsWith('test/integration/') && !LIVE_FILES.includes(f) && !OFFLINE_FILES.includes(f),
);

// @implements CI-1
console.log(
  `vitest: ${results.length - failed.length - skipped.length} passed, ${failed.length} failed, ${skipped.length} skipped/todo ` +
    `(${reported.size} of the ${inTree.size} test files the tree holds reported)`,
);

// @implements CI-1
if (failed.length > 0) problems.push(`${failed.length} vitest test(s) FAILED:\n` + named(failed));
if (skipped.length > SKIP_BUDGET) {
  problems.push(
    `${skipped.length} vitest test(s) SKIPPED or TODO, budget ${SKIP_BUDGET}. A skipped test is not a passing test, and vitest reports \`success: true\` beside them:\n` +
      named(skipped) +
      `\n\n      SKIP_INTEGRATION_TESTS=1 in the environment takes the whole live-DB half of this suite\n` +
      `      out of the run and looks exactly like this (test/helpers/setup.ts:13). Bring the stack up\n` +
      `      and unset it:  npm run docker:livedb:up`,
  );
}
if (silent.length > 0) {
  problems.push(
    `${silent.length} test file(s) the tree holds reported NO test — they did not run, and a suite that shrank reports no skips:\n` +
      list(silent) +
      `\n\n      A path argument (\`vitest run test/unit\`), a narrowed \`include\` in vitest.config.ts, a\n` +
      `      \`--testNamePattern\` and a file that fails to LOAD all look exactly like this.`,
  );
}
if (unglobbed.length > 0) {
  problems.push(
    `${unglobbed.length} file(s) in vitest's report are not matched by \`${INCLUDE}\`. The glob is wrong — and the check above is only as strong as the glob, so a broken glob passes it vacuously:\n` +
      list(unglobbed),
  );
}
if (liveGone.length > 0) {
  problems.push(
    `${liveGone.length} file(s) listed in LIVE_FILES are no longer in the tree — deleted or renamed:\n` +
      list(liveGone) +
      `\n\n      Nothing else notices this: a glob cannot miss a file that is not there, and the other\n` +
      `      eighteen still gate on the same SKIP_INTEGRATION_TESTS.`,
  );
}
if (unclassified.length > 0) {
  problems.push(
    `${unclassified.length} file(s) under test/integration are in neither LIVE_FILES nor OFFLINE_FILES, so deleting one would be silent AND phase 2 does not know whether it may pass without a server:\n` +
      list(unclassified),
  );
}
// @implements CI-1
const offlineGone = OFFLINE_FILES.filter((f) => !allFiles.has(f));
// @implements CI-1
if (offlineGone.length > 0) {
  problems.push(`${offlineGone.length} file(s) listed in OFFLINE_FILES are no longer in the tree — deleted or renamed:\n` + list(offlineGone));
}
if (results.length === 0) problems.push('vitest reported no tests at all — the suite never ran.');
exitProblem(run, label, problems);

// ── PHASE 2: the live legs really DIAL a database ───────────────────────────────────────────────────
//
// Everything above reads the OUTCOME of a run against a live server, and an outcome cannot distinguish a
// leg that queried the database from a leg whose body is empty: both pass. So the live files are run
// again against a database that is NOT THERE, and a test that PASSES anyway never touched a server —
// unless it is named in OFFLINE_TESTS, which then must pass.
//
// #230 removed the FALSE-PASS this used to see: `Mysql.test.ts` reported all 28 as PASSED with no MySQL
// because each test opened with `if (!mysqlAvailable) return;`. Its `beforeAll` now throws, so those
// tests report SKIPPED and no longer pass without a server. But a throwing beforeAll makes them SKIP,
// not run — so phase 2 still cannot tell an emptied body from a real one in Mysql (or any hook-guarded
// file); it catches that only where the test's OWN body dials, e.g. Postgres. See the green line's SCOPE.
// @implements CI-1
if (problems.length === 0 && integration.length > 0) {
  const out2 = join(mkdtempSync(join(tmpdir(), 'litedbmodel-vitest-p2-')), 'vitest.json');
  const p2 = mustHaveStarted(
    await runOwned(
      join(ROOT, 'node_modules', '.bin', 'vitest'),
      ['run', ...integration, '--reporter=default', '--reporter=json', `--outputFile.json=${out2}`],
      { cwd: ROOT, stdout: 'inherit', env: UNREACHABLE },
    ),
    `${label} test/integration (unreachable database)`,
  );
  if (!existsSync(out2)) {
    problems.push(`the unreachable-database re-run wrote no json report, so nothing was learned from it. (exit ${p2.exit})`);
  } else {
    const j2 = JSON.parse(readFileSync(out2, 'utf8'));
    /** `<file> › <fullName>` → status, for the live files only. */
    const verdicts = new Map();
    for (const f of j2.testResults) {
      const file = relative(ROOT, f.name).split(sep).join('/');
      if (!LIVE_FILES.includes(file)) continue;
      for (const r of f.assertionResults ?? []) verdicts.set(`${file} › ${r.fullName || r.title}`, r.status);
    }
    const passedWithoutServer = [...verdicts].filter(([k, v]) => v === 'passed' && !OFFLINE_TESTS.includes(k)).map(([k]) => k);
    const misclassified = offline.filter((k) => verdicts.has(k) && verdicts.get(k) !== 'passed');
    const staleOffline = offline.filter((k) => !verdicts.has(k));
    if (passedWithoutServer.length > 0) {
      problems.push(
        `${passedWithoutServer.length} test(s) in a live-DB file PASSED with no database behind them (${UNREACHABLE.TEST_DB_HOST}:${UNREACHABLE.TEST_DB_PORT} refuses every connection). A test that passes without a server never dialled one, so its green above says nothing about a live database:\n` +
          list(passedWithoutServer) +
          `\n\n      An emptied body, a removed assertion block, and a bail-out that RETURNS instead of\n` +
          `      failing (#230) all look exactly like this. If the test needs no server, name it in\n` +
          `      OFFLINE_TESTS.`,
      );
    }
    if (misclassified.length > 0) {
      problems.push(
        `${misclassified.length} test(s) named in OFFLINE_TESTS did NOT pass against an unreachable database, so they are not offline tests after all:\n` +
          list(misclassified) +
          `\n\n      An entry there excuses a test from "must not pass without a server". One that needs a\n` +
          `      server must be removed from the list, not excused by it.`,
      );
    }
    if (staleOffline.length > 0) {
      problems.push(
        `${staleOffline.length} entry/entries in OFFLINE_TESTS name a test the unreachable-database run never reported — renamed, moved or deleted:\n` + list(staleOffline),
      );
    }
    console.log(
      `phase 2: ${verdicts.size} test(s) across the ${liveCount} live-DB files re-run against ${UNREACHABLE.TEST_DB_HOST}:${UNREACHABLE.TEST_DB_PORT}; ` +
        `none passed except the ${offline.length} named in OFFLINE_TESTS`,
    );
  }
}

// @implements CI-1
report(
  problems,
  `✅ the live-DB gates ${GATES_ENV} declares were OPEN in this process before vitest started; every one of the\n` +
    `   ${inTree.size} test files \`${INCLUDE}\` matches reported at least one test in vitest's own --reporter=json report,\n` +
    `   and all ${results.length} of them passed (${skipped.length} skipped or todo, budget ${SKIP_BUDGET}) — so no inherited\n` +
    `   SKIP_INTEGRATION_TESTS=1 took the live-DB half out of the run, which vitest itself would have called\n` +
    `   \`success: true\`. All ${liveCount} live-DB files listed in LIVE_FILES are still present in the tree.\n` +
    `   The ${liveCount} live-DB files were then run AGAIN against an UNREACHABLE database (${UNREACHABLE.TEST_DB_HOST}:${UNREACHABLE.TEST_DB_PORT}) and NO test\n` +
    `   passed there except the ${offline.length} named in OFFLINE_TESTS, which were required to — so no live test passes\n` +
    `   with no server behind it (an emptied body or a bail-out that RETURNS would, #230).\n` +
    `   SCOPE, and it falls GREEN: phase 2 tells an emptied body from a real one ONLY for a test whose OWN\n` +
    `   body dials — measured, ~47 of the live tests (Postgres + MultiDB), where an emptied body FLIPS to\n` +
    `   passed against the dead server and is named. A file that dials in a HOOK (beforeAll/beforeEach) is\n` +
    `   fail-closed — correct — but its tests then report SKIPPED or hook-FAILED whatever their bodies say,\n` +
    `   so phase 2 cannot probe an emptied body there. Moving a file's connect out of its hooks is the only\n` +
    `   thing that would widen this, and is a test-architecture change, not a gate one.\n` +
    `   Also not proven: that a leg ASSERTED anything useful about what it read.`,
);
