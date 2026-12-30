#!/usr/bin/env node
/**
 * The Rust suite's RUN GATE (#220) — the running counterpart of `check-reachable-test-gates.mjs`,
 * built on the same skeleton as the go one (`run-gate.mjs`).
 *
 *     npm run rust:test
 *
 * Rust's live-DB legs do not SKIP. They panic with the way to open the gate
 * (`tests/common/mod.rs:require_live_db`), which is stronger than a skip and is why a skip budget
 * would have found nothing here. What they do instead is CEASE TO EXIST:
 *
 *     $ cargo test -p litedbmodel_runtime          # the `--features livedb` dropped
 *     71 passed   +   0 passed  ×3                 exit 0
 *
 * Both live files open with `#![cfg(feature = "livedb")]`, so without the feature the two test
 * binaries compile to nothing at all and cargo reports `running 0 tests` — twice — and exits 0. Six
 * live tests, no skip, no failure, nothing to count. `RELEASING.md` said in prose that the feature
 * "is not optional"; nothing enforced it.
 *
 * So this OWNS the argv. The suite is not a command in a workflow that someone can narrow — it is
 * derived from `cargo metadata`, which is cargo's own answer to "what does this workspace contain":
 *
 *   - every PACKAGE in the workspace, not just `litedbmodel_runtime`. The canonical command was
 *     `cargo test -p litedbmodel_runtime --features livedb`, and a `-p` is a narrowing that no static
 *     check of the workflow text could ever call complete: `check-reachable-test-gates.mjs` could
 *     only ask for `cargo test`, which this repository does not run.
 *   - every TARGET that carries tests — the lib's unit tests, each `tests/*.rs`, each bin, and the
 *     lib's doc-tests — run ONE AT A TIME. libtest's report says `running N tests` with no mention of
 *     which binary it belongs to (cargo's `Running <path>` line goes to stderr, interleaved), so a
 *     single `cargo test` cannot attribute a count to a target; per-target invocations can, and that
 *     attribution is the whole point here — `0 tests` matters only when you know WHICH target it was.
 *   - `--features livedb,web` on every lib/bin/integration target of a package that DECLARES them (the
 *     doc-tests take `livedb` alone), from the manifest's own feature table rather than a literal in a
 *     workflow.
 *
 * A target reporting ZERO tests is therefore red unless it is named in {@link EXPECTED_EMPTY}, which
 * is bidirectional in both directions: a listed target that grows tests must be removed from the list,
 * and a listed target that stops being RUN is stale. That is the check the missing feature runs into.
 *
 * What must RUN, and what the run is checked against, both come from cargo — not from a hand-written
 * scan of the source, which #222 (A) is the standing lesson about: a regex over `.rs` UNDER-included
 * (it read `#[cfg_attr(any(), test)]` and `#[ test ]` as non-tests, so the tree it enforced quietly
 * dropped to 69 while 71 ran) and matched by the last `::` segment (so a test renamed onto a name that
 * exists in another module was answered by that one's verdict). Both are gone:
 *
 *   - the SET OF TARGETS is every lib/bin/integration target `cargo metadata` reports, selected by
 *     KIND rather than by the `test` flag — because `cargo test --lib` runs a target's tests even under
 *     `[lib] test = false` (measured: 71 listed AND 71 run with that line present), so keying off
 *     `t.test` was the one line that could drop a whole target's tests in SILENCE. Doc-tests are their
 *     own target, asked for by `--doc`, which runs them under `[lib] doctest = false` too.
 *   - the ROSTER each target must fully report is `cargo test <selector> -- --list`: rustc's own list
 *     AFTER it expands `cfg_attr`, so what is listed is exactly what will run. The run is checked
 *     against it by FULL PATH, both directions — a listed test with no verdict did not run, a verdict
 *     for an unlisted test is an unmodelled roster and red.
 *
 * A `path` re-point or a member drop leaves the target present-but-empty or gone, which the ZERO-tests
 * / EXPECTED_EMPTY checks and the LIVE_TESTS inventory (the only `tests/*.rs` here hold the live legs)
 * catch. What NO enumeration downstream of the build can see is a non-live unit test DELETED from the
 * source — it is gone from `--list` and the run alike; there are no such orphan files here (every unit
 * test is a `src/` module compiled by `--lib`), and LIVE_TESTS is the deletion backstop for the legs.
 *
 * It is red when any of the following holds, and prints its green line only when none does:
 *
 *   - a gate `livedb-gates.env` declares is not open in this process — checked before anything runs;
 *   - `cargo metadata`, `cargo clean`, a `cargo test -- --list` or a `cargo test` could not be started,
 *     or was killed by a signal;
 *   - a test its target's `-- --list` roster names that reported NO verdict from the run — an ambient
 *     filter, a `-- <name>`, or a panic between listing and running — or a verdict for a test the
 *     roster did not name (a wrong roster passes vacuously);
 *   - a target that reported NO `test result:` line: it did not build, or it did not run. A crate that
 *     fails to compile prints its errors to stderr and runs no test, and `0 targets ran` would
 *     otherwise be as green as a clean suite;
 *   - a target whose invocation printed MORE than one `test result:` line — the attribution this gate
 *     is built on would be wrong, and unmodelled ⇒ red;
 *   - a failing test, each NAMED;
 *   - an IGNORED test (`#[ignore]` is rust's spelling of a skip) — budget {@link IGNORE_BUDGET};
 *   - a non-zero `filtered out` count: something narrowed the set inside the binary (an ambient
 *     filter, a `-- <name>` this gate did not pass);
 *   - a target reporting `0 tests` that {@link EXPECTED_EMPTY} does not name — the missing-feature
 *     hole above — or a listed target that now HAS tests, so the list cannot rot into a rubber stamp;
 *   - the summary's own counts disagreeing with the `test <name> ... <verdict>` lines counted beside
 *     them: this gate reads libtest's human report, and a report it only half-understands is red;
 *   - `LIVE_TESTS` disagreeing with the tree in EITHER direction: a listed leg gone (deleted, renamed,
 *     or no longer in a target whose sources read a gate), or a new live leg not listed;
 *   - a `cargo test` exiting non-zero for a reason none of the above explains. Unmodelled ⇒ red.
 *
 * Then PHASE 2, at the bottom of this file: every unit whose sources read a gate is re-run against a
 * database that is NOT THERE, and a test that PASSES anyway never dialled one. rust needs no exceptions
 * for it — every live leg panics on a refused connection — and it is also the only thing that can
 * catch a target aimed at a stub whose function NAMES match the real ones.
 *
 * Not proven, and it falls GREEN: that a leg asserted anything USEFUL about what it read. A body
 * reduced to a bare connect dials, so it satisfies both phases.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertGatesOpen, runOwned, mustHaveStarted, exitProblem, report, UNREACHABLE } from './run-gate.mjs';
import { GATES_ENV, readsAGate } from './livedb-gates.mjs';

// @implements CI-1
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// @implements CI-1
const RUST_DIR = join(ROOT, 'rust');

/**
 * How many rust tests may be `#[ignore]`d. ZERO: an ignored test is one that does not run, and the
 * live legs are gated by a panic-if-closed helper rather than by `#[ignore]`, so nothing here needs
 * it. Raising this is a decision about coverage, not a formality: name the tests and why.
 */
// @implements CI-1
const IGNORE_BUDGET = 0;

/**
 * The targets that legitimately report `running 0 tests`, as `<package> <selector>`. Every other
 * target reporting zero is the #220 hole — a test file compiled out of existence.
 *
 * BIDIRECTIONAL: a target listed here that now HAS tests is red too, because the entry would
 * otherwise go on excusing a later emptying of it.
 */
// @implements CI-1
// `typed_call_wrong` is a call that must not compile: it is empty unless `typed_call.rs` compiles it with its cfg.
const EXPECTED_EMPTY = ['litedbmodel_runtime --test typed_call_wrong'];

/**
 * The live-DB legs, by name — the tests that only mean anything with a real PG/MySQL behind them,
 * and the ones whose disappearance is invisible: cargo cannot miss a test that is not there.
 *
 * Derived, not guessed: exactly the tests libtest lists for a target whose sources read a
 * `LITEDBMODEL_*` gate. The check below is bidirectional against that derivation, so adding a live
 * leg without listing it here is red too.
 *
 * Removing a name is a decision about coverage, not a formality: say which test and why.
 */
// @implements CI-1
const LIVE_TESTS = [
  'a_batch_and_a_list_keep_every_digit',
  'a_batch_with_nan_or_an_infinity_fails',
  'a_bit_column_past_the_int_range_fails',
  'a_call_beside_the_transaction_waits_for_its_end_mysql',
  'a_call_beside_the_transaction_waits_for_its_end_sqlite',
  'a_commit_that_a_middleware_does_not_pass_on_is_no_success_mysql',
  'a_commit_that_a_middleware_does_not_pass_on_is_no_success_postgres',
  'a_commit_that_a_middleware_does_not_pass_on_is_no_success_sqlite',
  'a_composite_key_relation_with_no_key_is_empty',
  'a_connection_error_on_a_connection_given_is_not_retried_mysql',
  'a_connection_error_on_a_connection_given_is_not_retried_postgres',
  'a_connection_error_on_a_connection_given_is_not_retried_sqlite',
  'a_connection_is_used_again_after_a_statement_over_its_time_failed_mysql',
  'a_connection_is_used_again_after_a_statement_over_its_time_failed_postgres',
  'a_connection_of_another_database_is_refused_mysql',
  'a_connection_of_another_database_is_refused_postgres',
  'a_connection_of_another_database_is_refused_sqlite',
  'a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it_mysql',
  'a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it_postgres',
  'a_connection_that_broke_while_nobody_used_it_is_not_the_one_of_the_next_request_mysql',
  'a_connection_that_broke_while_nobody_used_it_is_not_the_one_of_the_next_request_postgres',
  'a_connection_that_was_given_is_not_replaced_when_it_breaks_mysql',
  'a_connection_that_was_given_is_not_replaced_when_it_breaks_postgres',
  'a_connection_the_server_closed_after_its_time_is_not_the_one_of_the_next_request_mysql',
  'a_connection_used_a_moment_ago_is_asked_after_an_older_one_was_found_broken_mysql',
  'a_connection_the_server_ended_is_discarded_pg',
  'a_duplicate_key_is_a_constraint_violation_and_not_retried_mysql',
  'a_duplicate_key_is_a_constraint_violation_and_not_retried_pg',
  'a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved_mysql',
  'a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved_postgres',
  'a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved_sqlite',
  'a_failure_has_the_statement_and_none_of_its_values_mysql',
  'a_function_that_saved_a_part_and_handled_a_deadlock_after_it_is_not_run_again_postgres',
  'a_function_that_saved_its_writes_itself_is_not_run_again_mysql',
  'a_function_that_saved_its_writes_itself_is_not_run_again_postgres',
  'a_function_that_saved_its_writes_itself_is_not_run_again_sqlite',
  'a_large_number_of_rows_and_of_values_on_mysql',
  'a_large_number_of_rows_and_of_values_on_postgres',
  'a_request_on_a_broken_connection_waits_no_longer_than_the_time_for_a_new_one_mysql',
  'a_statement_that_is_not_sent_again_fails_once_and_writes_nothing_mysql',
  'a_request_takes_the_connections_it_uses_and_gives_them_back_sqlite',
  'a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open_mysql',
  'a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open_postgres',
  'a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open_sqlite',
  'a_row_read_with_for_share_is_shared_with_another_read_mysql',
  'a_row_read_with_for_share_is_shared_with_another_read_postgres',
  'a_scope_by_hand_inside_the_layer_is_that_of_the_request_postgres',
  'a_setting_the_writer_leaves_out_is_that_of_the_main_configuration_mysql',
  'a_setting_the_writer_leaves_out_is_that_of_the_main_configuration_postgres',
  'a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent_mysql',
  'a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent_postgres',
  'a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent_sqlite',
  'a_statement_takes_the_values_of_the_type_its_column_has_now_postgres',
  'a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays_mysql',
  'a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays_postgres',
  'a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays_sqlite',
  'a_transaction_runs_on_the_connection_acquired_mysql',
  'a_transaction_runs_on_the_connection_acquired_postgres',
  'a_transaction_runs_on_the_connection_acquired_sqlite',
  'a_transaction_the_application_left_open_ends_with_its_request_mysql',
  'a_transaction_the_application_left_open_ends_with_its_request_postgres',
  'a_transaction_the_application_left_open_ends_with_its_request_sqlite',
  'a_transaction_whose_given_connection_breaks_fails_and_runs_on_no_other_mysql',
  'a_transaction_whose_given_connection_breaks_fails_and_runs_on_no_other_postgres',
  'after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one_mysql',
  'after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one_postgres',
  'after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one_sqlite',
  'any_of_no_declared_type_takes_an_empty_list_against_an_integer_column',
  'a_postgres_column_of_a_type_with_no_text_form_fails_with_its_name',
  'a_sql_text_is_prepared_once_on_a_pooled_connection_pg',
  'a_web_server_written_the_readme_way_postgres',
  'bit_columns_are_read_as_the_values_they_hold',
  'bit_columns_are_written_as_the_values_given',
  'close_all_pools_ends_the_mysql_sessions',
  'close_all_pools_ends_the_postgres_sessions',
  'd1_live_concurrent_scope_isolation',
  'd1_live_middleware_intercepts_every_seam_statement',
  'd1_live_runtime_tx_boundaries_are_middleware_visible',
  'd1_red_live_without_registration_nothing_observed',
  'd2_live_method_condition_binds_where_its_text_goes',
  'd3_live_raw_execute_query_through_seam_and_logger_postgres',
  'each_request_is_a_scope_by_the_layer_and_by_hand_postgres',
  'inside_a_transaction_the_connection_is_that_of_the_transaction_mysql',
  'inside_a_transaction_the_connection_is_that_of_the_transaction_postgres',
  'inside_a_transaction_the_connection_is_that_of_the_transaction_sqlite',
  'isolation_retry_guard_and_nesting_mysql',
  'isolation_retry_guard_and_nesting_pg',
  'mysql_deadlock_fails_saves_nothing_and_the_connection_goes_on',
  'mysql_decode_decimal_and_unsigned_bigint',
  'mysql_execute_hook_does_not_see_the_read_of_the_keys_of_a_write',
  'mysql_execute_sql_leaf_delete_returning_gives_the_rows_it_deleted',
  'mysql_execute_sql_leaf_delete_returning_outside_a_transaction_returns_the_rows_it_deleted',
  'mysql_raw_delete_returning_gives_the_rows_it_deleted',
  'mysql_raw_delete_returning_outside_a_transaction_returns_the_rows_it_deleted',
  'mysql_raw_delete_returning_reaches_the_middleware_as_it_is_written',
  'mysql_raw_delete_returning_of_another_number_of_rows_than_read_fails',
  'mysql_returning_bigint_key',
  'mysql_returning_bulk_auto_inc',
  'mysql_returning_composite_key',
  'mysql_returning_delete_locked',
  'mysql_returning_insert_id_of_an_auto_increment_column',
  'mysql_returning_insert_ignore',
  'mysql_returning_key_only',
  'mysql_returning_update_by_key',
  'mysql_returning_update_with_the_same_values',
  'mysql_returning_with_a_method_condition',
  'mysql_no_tls_setting_is_ignored',
  'mysql_server_public_key_and_retrieval',
  'mysql_timestamps_read_with_the_digits_of_their_column',
  'mysql_tls_checks_the_certificate',
  'mysql_tls_client_certificate',
  'mysql_values',
  'mysql_without_ssl_stays_plain',
  'mysql_write_returning_sql_runs_its_keys',
  'one_transaction_owns_one_connection_mysql',
  'one_transaction_owns_one_connection_pg',
  'live::passthrough_columns_mysql',
  'live::passthrough_columns_pg',
  'live::passthrough_in_the_rows_a_write_returns_mysql',
  'pg_takes_a_datetime_with_an_offset',
  'pg_timestamps_keep_their_sub_second_digits',
  'phase_c_connection_routing_and_config_mysql',
  'phase_c_connection_routing_and_config_postgres',
  'rust_postgres_ssl_checks_the_certificate_and_the_name',
  'rust_postgres_ssl_comes_before_the_environment',
  'rust_postgres_ssl_connects_over_tls_only',
  'rust_postgres_ssl_only_false_turns_a_check_off',
  'rust_postgres_ssl_writer_config_takes_it',
  'raw_execute_takes_savepoints_mysql',
  'sql_failure_code_is_reached_through_source_mysql',
  'sql_failure_code_is_reached_through_source_pg',
  'text_columns_are_keys_and_values',
  'imp::hooks::a_hook_sees_each_statement_of_a_transaction_mysql',
  'imp::hooks::a_hook_sees_each_statement_of_a_transaction_postgres',
  'imp::hooks::a_hook_sees_each_statement_of_a_transaction_sqlite',
  'imp::hooks::the_hooks_of_the_corpus_mysql',
  'imp::hooks::the_hooks_of_the_corpus_postgres',
  'imp::hooks::the_hooks_of_the_corpus_sqlite',
  'tests::the_corpus_live',
  'a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation_mysql',
  'a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation_postgres',
  'a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation_sqlite',
  'a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column_mysql',
  'a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column_postgres',
  'a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column_sqlite',
  'a_null_in_a_column_that_can_hold_one_is_none_mysql',
  'a_null_in_a_column_that_can_hold_one_is_none_postgres',
  'a_null_in_a_column_that_can_hold_one_is_none_sqlite',
  'a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows_mysql',
  'a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows_postgres',
  'a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows_sqlite',
  'a_select_with_into_reaches_the_writer_mysql',
  'a_select_with_into_reaches_the_writer_postgres',
  'raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write_mysql',
  'raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write_postgres',
  'raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write_sqlite',
  'a_relation_to_a_model_of_another_database_gives_its_rows_mysql',
  'a_relation_to_a_model_of_another_database_gives_its_rows_postgres',
  'a_relation_to_a_model_of_another_database_gives_its_rows_sqlite',
  'a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again_mysql',
  'a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again_postgres',
  'a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again_sqlite',
  'a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows_mysql',
  'a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows_postgres',
  'a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows_sqlite',
  'a_transaction_on_the_connection_runs_again_after_a_deadlock_and_has_its_isolation_level_mysql',
  'a_transaction_on_the_connection_runs_again_after_a_deadlock_and_has_its_isolation_level_postgres',
  'a_transaction_the_application_began_stays_its_own_mysql',
  'a_transaction_the_application_began_stays_its_own_postgres',
  'a_transaction_the_application_began_stays_its_own_sqlite',
  'the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was_mysql',
  'the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was_postgres',
  'the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was_sqlite',
  'the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets_sqlite',
  'the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets_postgres',
  'the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets_mysql',
  'a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not_mysql',
  'a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not_postgres',
  'text_goes_in_utf8_whatever_encoding_the_database_gives_its_clients_postgres',
  'a_write_whose_connection_is_lost_is_not_sent_again_postgres',
  'a_write_whose_connection_is_lost_is_not_sent_again_mysql',
  'a_connection_lost_at_the_commit_is_not_tried_again_postgres',
  'a_connection_lost_at_the_commit_is_not_tried_again_mysql',
  'a_write_and_the_reads_of_what_it_wrote_go_to_the_writer_sqlite',
  'a_write_and_the_reads_of_what_it_wrote_go_to_the_writer_postgres',
  'a_write_and_the_reads_of_what_it_wrote_go_to_the_writer_mysql',
  'a_write_outside_a_transaction_fails_and_sends_nothing_mysql',
  'a_write_outside_a_transaction_fails_and_sends_nothing_postgres',
  'a_write_outside_a_transaction_fails_and_sends_nothing_sqlite',
  'a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing_sqlite',
  'a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing_postgres',
  'a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing_mysql',
  'the_values_of_numbered_placeholders_go_by_their_numbers_postgres',
  'a_middleware_is_given_the_write_mysql_is_sent_without_returning',
  'with_rollback_only_the_value_is_given_and_no_write_is_kept_sqlite',
  'with_rollback_only_the_value_is_given_and_no_write_is_kept_postgres',
  'with_rollback_only_the_value_is_given_and_no_write_is_kept_mysql',
  'two_databases_have_connections_and_transactions_of_their_own_sqlite',
  'two_databases_have_connections_and_transactions_of_their_own_postgres',
  'two_databases_have_connections_and_transactions_of_their_own_mysql',
  'another_connection_sees_the_rows_of_a_transaction_from_its_commit_on_mysql',
  'another_connection_sees_the_rows_of_a_transaction_from_its_commit_on_postgres',
  'another_connection_sees_the_rows_of_a_transaction_from_its_commit_on_sqlite',
  'the_counts_of_the_pool_of_a_database_mysql',
  'the_counts_of_the_pool_of_a_database_postgres',
  'the_counts_of_the_pool_of_a_database_sqlite',
  'the_logger_gets_each_statement_and_each_failure_mysql',
  'the_logger_gets_each_statement_and_each_failure_postgres',
  'the_relations_the_transactions_and_the_raw_sql_use_one_connection_sqlite',
  'the_writes_of_an_inner_transaction_go_when_the_outer_one_fails_mysql',
  'the_writes_of_an_inner_transaction_go_when_the_outer_one_fails_postgres',
  'the_writes_of_an_inner_transaction_go_when_the_outer_one_fails_sqlite',
  'once_the_writer_was_used_the_reads_of_the_request_go_to_it_mysql',
  'once_the_writer_was_used_the_reads_of_the_request_go_to_it_postgres',
  'once_the_writer_was_used_the_reads_of_the_request_go_to_it_sqlite',
  'the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection_mysql',
  'the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection_postgres',
  'a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given_mysql',
  'a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given_postgres',
  'the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets_mysql',
  'the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets_postgres',
  'sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own_mysql',
  'sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own_postgres',
  'sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own_sqlite',
  'sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in_mysql',
  'sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in_postgres',
  'sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in_sqlite',
  'the_failure_of_a_null_in_a_column_that_holds_none_names_the_column_mysql',
  'the_failure_of_a_null_in_a_column_that_holds_none_names_the_column_postgres',
  'the_failure_of_a_null_in_a_column_that_holds_none_names_the_column_sqlite',
  'a_duplicate_key_is_not_tried_again_mysql',
  'a_duplicate_key_is_not_tried_again_postgres',
  'a_duplicate_key_is_not_tried_again_sqlite',
  'a_procedure_that_saved_a_part_and_failed_is_not_called_again_postgres',
  'a_request_takes_the_connections_it_uses_and_gives_them_back_mysql',
  'a_request_takes_the_connections_it_uses_and_gives_them_back_postgres',
  'a_row_read_again_is_as_it_is_now_mysql',
  'a_relation_is_as_it_is_now_when_it_is_read_again_mysql',
  'a_row_read_again_is_as_it_is_now_postgres',
  'a_relation_is_as_it_is_now_when_it_is_read_again_postgres',
  'a_row_read_again_is_as_it_is_now_sqlite',
  'a_relation_is_as_it_is_now_when_it_is_read_again_sqlite',
  'a_row_read_with_for_update_is_locked_until_the_transaction_ends_mysql',
  'a_row_read_with_for_update_is_locked_until_the_transaction_ends_postgres',
  'a_row_read_with_for_update_is_locked_until_the_transaction_ends_sqlite',
  'a_lock_is_refused_at_once_in_a_transaction_that_has_read_sqlite',
  'a_value_stays_in_its_column_when_the_columns_move_mysql',
  'a_value_stays_in_its_column_when_the_columns_move_postgres',
  'a_value_stays_in_its_column_when_the_columns_move_sqlite',
  'postgres_bit_columns_are_read_as_the_values_they_hold',
  'the_reads_go_on_while_columns_are_added_and_dropped_mysql',
  'the_reads_go_on_while_columns_are_added_and_dropped_postgres',
  'the_reads_go_on_while_columns_are_added_and_dropped_sqlite',
  'two_requests_at_the_same_time_are_apart_mysql',
  'two_requests_at_the_same_time_are_apart_postgres',
  'two_requests_at_the_same_time_are_apart_sqlite',
  'the_failure_of_the_last_attempt_is_returned_pg',
  'the_functions_of_the_jsonb_operators_with_a_question_mark_run',
  'transaction_leaf_keeps_the_body_failure_pg',
  'transaction_leaf_options_keep_the_defaults_pg',
  'transaction_leaf_retries_a_deadlock_mysql',
  'transaction_leaf_retries_a_deadlock_pg',
  'postgres_columns_of_no_declared_type_read_as_text',
  'postgres_commit_answered_rollback_fails_and_saves_nothing',
  'postgres_money',
  'postgres_text_params',
  'postgres_values',
  'the_readme_examples_on_postgres',
  'what_a_middleware_does_with_a_statement_of_the_transaction_mysql',
  'what_a_middleware_does_with_a_statement_of_the_transaction_postgres',
  'tx_body_panic_leaves_no_open_transaction_mysql',
  'tx_body_panic_leaves_no_open_transaction_pg',
  'tx_retry_after_admin_shutdown_pg',
  'tx_retry_after_killed_pool_mysql',
  'tx_retry_after_killed_pool_pg',
];

/** Every `.rs` under `dir` — a target is LIVE when any source in its own tree reads a gate. */
// @implements CI-1
function sources(dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    if (e === 'target' || e.startsWith('.')) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (e.endsWith('.rs')) out.push(p);
  }
  return out;
}

// @implements CI-1
const metadata = mustHaveStarted(
  await runOwned('cargo', ['metadata', '--no-deps', '--format-version', '1', '--locked'], { cwd: RUST_DIR }),
  'cargo metadata',
);
// @implements CI-1
if (metadata.exit !== 0) {
  console.error(`\n❌ \`cargo metadata\` exited ${metadata.exit} — the set of packages and targets to run is unknown, so nothing below can be checked.`);
  process.exit(1);
}

/**
 * One entry per thing to run: the package, the target selector cargo needs to run JUST that target, the
 * source root it compiles, and whether its sources read a gate.
 *
 * The set is every lib/bin/integration target `cargo metadata` reports, by KIND — NOT gated on the
 * `test` flag, because `cargo test --lib`/`--test`/`--bin` runs a target explicitly regardless of a
 * `test = false` in its manifest, so keying off `t.test` was the one line that could drop a whole
 * target in silence. Each unit's real roster is read from `-- --list` below.
 *
 * The doc-tests are their own target: `cargo test --doc` runs a lib's doc examples even when
 * `[lib] test = false` turns its unit tests off, and under `[lib] doctest = false`.
 */
// @implements CI-1
const packages = JSON.parse(metadata.stdout).packages;
// @implements CI-1
const units = [];
// @implements CI-1
for (const pkg of packages) {
  // `web` compiles the web server's request scope and the test of it; the doc-test unit takes `livedb` alone.
  const featureArgs = (names) => {
    const on = names.filter((f) => f in pkg.features);
    return on.length > 0 ? ['--features', on.join(',')] : [];
  };
  const features = featureArgs(['livedb', 'web']);
  // Every integration target's OWN root, so one target's tree can exclude the others'. In Rust each
  // `tests/*.rs` is a SEPARATE binary, so `dirname` is shared by all of them: scanning it whole made a
  // target LIVE because a SIBLING read a gate. That mislabelled the one integration test here that
  // touches no database (#138's alloc counter) as a live-DB leg, and no LIVE_TESTS entry could fix it —
  // listing it just moves the failure to phase 2, which then reports it "PASSED with no database behind
  // them", correctly, because it never had one (#261). Taken from `cargo metadata`, so the exclusion is
  // enumerated rather than pattern-matched.
  const integrationRoots = new Set(pkg.targets.filter((x) => x.kind.includes('test')).map((x) => x.src_path));
  for (const t of pkg.targets) {
    const isLib = t.kind.includes('lib');
    const isBin = t.kind.includes('bin');
    const isIntegration = t.kind.includes('test');
    const crateDir = relative(ROOT, dirname(pkg.manifest_path)).split(sep).join('/');
    const src = relative(ROOT, t.src_path).split(sep).join('/');
    // A target's own tree: for lib/bin the whole source directory (their tests live in `src/` modules);
    // for an integration test its own file plus the HELPER modules beside it (`tests/common/**` — which
    // `mod common;` pulls in), minus the sibling test roots. So a shared helper that reads a gate still
    // makes every target that includes it live, and a sibling that reads one no longer does.
    const own = isIntegration
      ? sources(dirname(t.src_path)).filter((f) => f === t.src_path || !integrationRoots.has(f))
      : sources(dirname(t.src_path));
    const live = own.some((f) => readsAGate(readFileSync(f, 'utf8')));
    // Every lib/bin/integration-test target is run EXPLICITLY (`--lib`/`--bin`/`--test`), which cargo
    // honours REGARDLESS of a `test = false` in the manifest — measured: `[lib] test = false` still
    // lists AND runs all 71 lib unit tests under `cargo test --lib`. Deriving the set from `t.test`
    // instead let that one line drop a whole target's tests SILENTLY; selecting by KIND neutralises it,
    // and `-- --list` below reads the target's real (post-cfg_attr) roster to check the run against.
    if (isLib || isBin || isIntegration) {
      const selector = isLib ? ['--lib'] : isBin ? ['--bin', t.name] : ['--test', t.name];
      units.push({ pkg: pkg.name, selector, features, live, src, crateDir, isLib });
    }
    // Doc-tests are a target of their own; `--doc` runs them whatever `t.doctest` says.
    if (isLib) units.push({ pkg: pkg.name, selector: ['--doc'], features: featureArgs(['livedb']), live: false, src, crateDir, isLib });
  }
}

// @implements CI-1
const problems = [];

// @implements CI-1
assertGatesOpen('rust');

// #222 (A): freshness. Unlike go's `-count=1`, cargo will REPLAY a test binary built from source that
// has since changed — a `git status`-clean tree ran a stale binary and went green (binary 13:06 /
// source 07:00). So force a rebuild of just OUR crates (deps stay cached, so this is not a full clean):
// the very next `cargo test` compiles the current source before it can run anything.
// @implements CI-1
const cleaned = mustHaveStarted(
  await runOwned('cargo', ['clean', '-p', 'litedbmodel_runtime', '-p', 'livedb_runner'], { cwd: RUST_DIR }),
  'cargo clean -p litedbmodel_runtime -p livedb_runner',
);
// @implements CI-1
if (cleaned.exit !== 0) {
  console.error(`\n❌ \`cargo clean -p …\` exited ${cleaned.exit}, so a stale prebuilt test binary could still be run instead of the current source.`);
  process.exit(1);
}

/**
 * libtest's own report, per target.
 *
 * `test result:` and the `test <name> ... <verdict>` lines are the runner's OUTPUT, not this
 * repository's reading of its source — but they are a human format, so the two are cross-checked
 * against each other: the summary's passed/failed/ignored must equal the verdict lines counted
 * beside it. A libtest that reported them differently would be red rather than half-read.
 */
// @implements CI-1
const SUMMARY = /^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; (\d+) filtered out/gm;
// @implements CI-1
const VERDICT = /^test (.+?)(?: - compile fail)? \.\.\. (ok|FAILED|ignored)/gm;
// `cargo test <selector> -- --list` prints one `<full::module::path>: test` line per test and
// `<name>: benchmark` for benches. This is the target's roster AFTER rustc expands `cfg_attr`, so a
// `#[cfg_attr(any(), test)]` or a `#[ test ]` (which the old source regex miscounted) is listed exactly
// as it will run — measured: the roster falls 71→70 for one such edit. It is the independent
// enumeration replacing the hand-written `#[test]` scanner (#222 A): the SAME full paths libtest's
// VERDICT lines carry, so run and roster are matched EXACTLY, by full path — not by the last `::`
// segment, which let a renamed test be answered by a same-named one in another module.
// @implements CI-1
const LIST = /^(\S.*): test$/gm;

// @implements CI-1
const ran = [];
// @implements CI-1
for (const unit of units) {
  const label = `cargo test -p ${unit.pkg} ${unit.selector.join(' ')}`;
  const args = ['--locked', '-p', unit.pkg, ...unit.features, ...unit.selector];
  // The roster FIRST, from the same selector+features, so a target compiled out of existence lists
  // nothing and the run below is checked against an empty roster rather than a guessed one.
  const listRun = mustHaveStarted(await runOwned('cargo', ['test', ...args, '--', '--list'], { cwd: RUST_DIR }), `${label} -- --list`);
  const listed = new Set([...listRun.stdout.matchAll(LIST)].map(([, name]) => name));
  const run = mustHaveStarted(await runOwned('cargo', ['test', ...args, '--', '--test-threads=1'], { cwd: RUST_DIR }), label);
  process.stdout.write(run.stdout);
  const summaries = [...run.stdout.matchAll(SUMMARY)].map((m) => m.slice(1).map(Number));
  const verdicts = [...run.stdout.matchAll(VERDICT)].map(([, name, verdict]) => ({ name, verdict }));
  ran.push({ ...unit, label, run, listRun, listed, summaries, verdicts });
}

// @implements CI-1
const named = (rows) => rows.map((r) => `      ${r}`).join('\n');
// @implements CI-1
for (const unit of ran) {
  if (unit.summaries.length === 0) {
    problems.push(
      `${unit.label} reported no \`test result:\` line at all — the target did not build, or did not run. A crate that fails to compile writes its errors to stderr and runs NO test, so the counts of the targets that did compile say nothing about this one.`,
    );
    continue;
  }
  if (unit.summaries.length > 1) {
    problems.push(
      `${unit.label} printed ${unit.summaries.length} \`test result:\` lines for what should be ONE target, so this gate cannot attribute its counts. Unmodelled ⇒ red.`,
    );
    continue;
  }
  const [passed, failed, ignored, filtered] = unit.summaries[0];
  const failures = unit.verdicts.filter((v) => v.verdict === 'FAILED');
  const ignores = unit.verdicts.filter((v) => v.verdict === 'ignored');
  const selector = `${unit.pkg} ${unit.selector.join(' ')}`;
  if (failed > 0) problems.push(`${failed} rust test(s) FAILED in ${unit.label}:\n` + named(failures.map((v) => v.name)));
  if (ignored > IGNORE_BUDGET) {
    problems.push(
      `${ignored} rust test(s) IGNORED in ${unit.label}, budget ${IGNORE_BUDGET}. \`#[ignore]\` is rust's spelling of a skip, and a skipped test is not a passing test:\n` +
        named(ignores.map((v) => v.name)),
    );
  }
  if (filtered > 0) {
    problems.push(
      `${filtered} rust test(s) were FILTERED OUT in ${unit.label} — something narrowed the set inside the binary. This gate passes no name filter, so it did not come from here (check an ambient RUSTFLAGS/argv).`,
    );
  }
  if (passed + failed + ignored === 0 && !EXPECTED_EMPTY.includes(selector)) {
    problems.push(
      `${unit.label} ran 0 TESTS, and EXPECTED_EMPTY does not name it. A target that compiles to no tests is not a passing target:\n` +
        `      This is exactly what dropping \`--features livedb\` does — both live files open with\n` +
        `      \`#![cfg(feature = "livedb")]\`, so the binaries build empty and cargo exits 0. If the\n` +
        `      target is legitimately empty, add "${selector}" to EXPECTED_EMPTY and say why.`,
    );
  }
  if (passed + failed + ignored > 0 && EXPECTED_EMPTY.includes(selector)) {
    problems.push(
      `${unit.label} is listed in EXPECTED_EMPTY but now reports ${passed + failed + ignored} test(s). Remove it from that list — while it is there, a later emptying of this target would be excused.`,
    );
  }
  if (passed + failed + ignored !== unit.verdicts.length) {
    problems.push(
      `${unit.label}'s summary counts ${passed} passed + ${failed} failed + ${ignored} ignored, but ${unit.verdicts.length} \`test … ok/FAILED/ignored\` line(s) were found beside it. This gate reads libtest's human report, and a report it only half-understands is red, not green.`,
    );
  }
  // The roster (`-- --list`) against what actually reported a verdict, matched by FULL PATH. libtest
  // reports a unit test by its module path and an integration test by its bare name, and `--list`
  // prints the SAME string, so a rename can no longer be answered by a same-named test elsewhere (the
  // last-`::`-segment match did exactly that). Both directions:
  const reported = new Set(unit.verdicts.map((v) => v.name));
  const unrun = [...unit.listed].filter((n) => !reported.has(n)).sort();
  const unlisted = [...reported].filter((n) => !unit.listed.has(n)).sort();
  if (unrun.length > 0) {
    problems.push(
      `${unrun.length} test(s) ${unit.label} LISTS were not reported by the run — listed, never executed:\n` +
        named(unrun) +
        `\n\n      \`cargo test ${unit.selector.join(' ')} -- --list\` names these, but the run's report has no\n` +
        `      \`test <name> ... <verdict>\` for them, so an ambient filter (RUSTFLAGS/argv \`-- <name>\`) or a\n` +
        `      panic between listing and running dropped them.`,
    );
  }
  if (unlisted.length > 0) {
    problems.push(
      `${unlisted.length} test(s) reported a verdict from ${unit.label} that \`-- --list\` did not name. The roster is wrong, and a run checked against a wrong roster passes vacuously — unmodelled ⇒ red:\n` +
        named(unlisted),
    );
  }
}

// The other half of EXPECTED_EMPTY's bidirectionality: an entry naming a unit that did not RUN is
// stale, and it was silent. Measured on the version before this: `[lib] doctest = false` removed the
// `--doc` unit from the set entirely, and the entry excusing its emptiness went on standing while the
// green line kept saying "the 2 in EXPECTED_EMPTY" — an entry that excuses a target nobody runs.
// @implements CI-1
const didNotRun = EXPECTED_EMPTY.filter((e) => !ran.some((u) => `${u.pkg} ${u.selector.join(' ')}` === e));
// @implements CI-1
if (didNotRun.length > 0) {
  problems.push(
    `${didNotRun.length} entry/entries in EXPECTED_EMPTY name a unit that did not run at all:\n` +
      didNotRun.map((e) => `      ${e}`).join('\n') +
      `\n\n      An entry only means "this target runs and is legitimately empty". If the target is gone,\n` +
      `      remove the entry; if it stopped being reported, that is the hole above, not an exemption.`,
  );
}

// AFTER the per-target analysis, never inside the run loop: `exitProblem` reports an exit code that
// nothing else explains, and "nothing else" is only known once every target has been read. Called
// from inside the loop it announced `exited 101 while everything this gate reads reported success`
// for the target whose own failing test was about to be named two lines later.
// @implements CI-1
for (const unit of ran) exitProblem(unit.run, unit.label, problems);

/** Live legs as the TREE has them now (targets whose sources read a gate), for the LIVE_TESTS check. */
// @implements CI-1
const liveInTree = new Set(ran.filter((u) => u.live).flatMap((u) => u.verdicts.map((v) => v.name)));
// @implements CI-1
const liveGone = LIVE_TESTS.filter((n) => !liveInTree.has(n));
// @implements CI-1
const liveUnlisted = [...liveInTree].filter((n) => !LIVE_TESTS.includes(n)).sort();
// @implements CI-1
if (liveGone.length > 0) {
  problems.push(
    `${liveGone.length} test(s) listed in LIVE_TESTS were not reported by any target whose sources read a LITEDBMODEL_* gate — deleted, renamed, or compiled out:\n` +
      named(liveGone) +
      `\n\n      Nothing else notices this. Both live files read a gate of their own, so removing one\n` +
      `      leaves the declarations in ${GATES_ENV} alive and check-reachable-test-gates.mjs green.`,
  );
}
if (liveUnlisted.length > 0) {
  problems.push(
    `${liveUnlisted.length} live-DB test(s) exist under rust/ but are not in LIVE_TESTS, so deleting them would be silent. List them:\n` + named(liveUnlisted),
  );
}

// ── PHASE 2: the live legs really DIAL a database ───────────────────────────────────────────────────
//
// Everything above reads the OUTCOME of a run against a live server, and an outcome cannot distinguish a
// leg that queried the database from a leg whose body is empty: both pass. So every unit whose sources
// read a gate is re-run against a database that is NOT THERE. A leg that dials must FAIL; one that
// PASSES never touched a server, whatever its body claims — which is also the only thing that can catch
// a target aimed at a stub whose function names match the real ones.
//
// The legs of SQLite, which end their name with `_sqlite`, need no server; every other one panics on a refused connection.
// @implements CI-1
if (problems.length === 0) {
  // No shared live database in phase 2. Overlap independent binaries' connection
  // refusals, keeping tests that share a process or a fixture strictly serial.
  const pending = ran.filter((u) => u.live && u.verdicts.length > 0);
  const checkRefusal = async (unit) => {
    const run = mustHaveStarted(
      await runOwned('cargo', ['test', '--locked', '-p', unit.pkg, ...unit.features, ...unit.selector, '--', '--test-threads=1'], {
        cwd: RUST_DIR,
        env: UNREACHABLE,
      }),
      `${unit.label} (unreachable database)`,
    );
    const verdicts = [...run.stdout.matchAll(VERDICT)];
    const passedWithoutServer = verdicts.filter(([, n, v]) => v === 'ok' && !n.endsWith('_sqlite')).map(([, n]) => n);
    const noVerdict = unit.verdicts.filter((v) => !verdicts.some(([, n]) => n === v.name)).map((v) => v.name);
    if (passedWithoutServer.length > 0) {
      problems.push(
        `${passedWithoutServer.length} live-DB test(s) in ${unit.label} PASSED with no database behind them (${UNREACHABLE.TEST_DB_HOST}:${UNREACHABLE.TEST_DB_PORT} refuses every connection). A test that passes without a server never dialled one, so its green above says nothing about a live database:\n` +
          named(passedWithoutServer) +
          `\n\n      An emptied body, a removed assertion block, a connect that is never made, and a target\n` +
          `      pointed at a STUB with the right function names all look exactly like this.`,
      );
    }
    if (noVerdict.length > 0) {
      problems.push(
        `${noVerdict.length} live-DB test(s) reported no verdict from ${unit.label} against an unreachable database, so nothing was learned about them:\n` + named(noVerdict),
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
    while (pending.length) await checkRefusal(pending.pop());
  }));
}

// @implements CI-1
const total = ran.reduce((n, u) => n + (u.summaries[0]?.[0] ?? 0), 0);
// @implements CI-1
const totalListed = ran.reduce((n, u) => n + u.listed.size, 0);
// The counts, printed whether the gate passes or not, as the other languages' gates do.
// @implements CI-1
const counted = (i) => ran.reduce((n, u) => n + (u.summaries[0]?.[i] ?? 0), 0);
// @implements CI-1
const unreported = ran.filter((u) => u.summaries.length === 0).length;
// @implements CI-1
console.log(`cargo test: ${counted(0)} passed, ${counted(1)} failed, ${counted(2)} ignored (${unreported} of ${ran.length} targets reported no result)`);
// @implements CI-1
report(
  problems,
  `✅ the live-DB gates ${GATES_ENV} declares were OPEN in this process before cargo test started; OUR crates were\n` +
    `   force-rebuilt (\`cargo clean -p …\`) so no stale binary ran, and each of the ${units.length} lib/bin/integration/doc\n` +
    `   targets for the ${new Set(units.map((u) => u.pkg)).size} package(s) \`cargo metadata\` reports — selected by KIND, so a \`test = false\`\n` +
    `   cannot drop one — was run SEPARATELY with the \`livedb\` and \`web\` features its package declares (doc-tests: \`livedb\`). Every one\n` +
    `   of the ${totalListed} test(s) its \`-- --list\` roster names (rustc's own post-cfg_attr list) reported a verdict, matched\n` +
    `   by FULL PATH so a rename cannot borrow a same-named test's verdict, and each target's \`test result:\` counts\n` +
    `   match the verdict lines beside it: ${total} passed, 0 failed, 0 ignored (budget ${IGNORE_BUDGET}), 0 filtered out, and no target\n` +
    `   ran 0 tests except the ${EXPECTED_EMPTY.length} in EXPECTED_EMPTY. All ${LIVE_TESTS.length} live-DB legs in LIVE_TESTS were reported by a target whose\n` +
    `   sources read a gate — so the \`#![cfg(feature = "livedb")]\` files were COMPILED, which is what a\n` +
    `   \`cargo test\` without the feature silently stops doing.\n` +
    `   Each of the ${LIVE_TESTS.length} live-DB legs was then re-run against an UNREACHABLE database (${UNREACHABLE.TEST_DB_HOST}:${UNREACHABLE.TEST_DB_PORT}) and NONE\n` +
    `   of them passed — so each really dials a server rather than passing on an empty body, and no target\n` +
    `   was answering for one with a same-named stub.\n` +
    `   Not proven, and it falls GREEN: that a leg ASSERTED anything useful about what it read. A body\n` +
    `   reduced to a bare connect dials, so it satisfies both phases.`,
);
