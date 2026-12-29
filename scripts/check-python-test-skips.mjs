#!/usr/bin/env node
/**
 * The Python suite's RUN GATE (#220) — the running counterpart of `check-reachable-test-gates.mjs`,
 * built on the same skeleton as the go one (`run-gate.mjs`).
 *
 *     npm run py:test
 *
 * pytest reports a skipped test as a success, so this exited 0 on this tree:
 *
 *     $ env -u LITEDBMODEL_LIVEDB -u LITEDBMODEL_TX_ISOLATION python3 -m pytest -q
 *     153 passed, 25 skipped
 *
 * Twenty-five live-DB legs — tx isolation, tx boundaries, connection routing, middleware and the live
 * corpus — reported nothing, and the run said `passed`. That is the same hole the #215 regression came
 * through in go (#219).
 *
 * So the gates are asserted OPEN before pytest starts, and the run is then checked against what the
 * TREE declares:
 *
 *   - the OUTCOMES come from `--junitxml`, pytest's own machine-readable report. The terse summary
 *     line is not enough: it counts skips but never NAMES them, and it cannot say which of the tests
 *     that exist are missing from it.
 *   - the DECLARATIONS come from Python's own parser. A `python3 -c` subprocess walks every `.py`
 *     under `python/tests` with `ast` and reports every `def test*` / `async def test*`, at module
 *     level or in any class. Not a regex of this repository's making: #222 (A) is what a hand-written
 *     source scanner is worth — it was fooled twice by comment and string syntax it did not model,
 *     and 361 lines of it were deleted in favour of asking the toolchain.
 *
 * Counting is not enough on its own, because a suite that SHRANK reports no skips. Every one of these
 * removes coverage while leaving a green summary, and every one is caught by the enumeration:
 *
 *     an ambient PYTEST_ADDOPTS=-k …          fewer tests run; the summary just gets smaller
 *     testpaths narrowed in pyproject.toml    a whole file stops being collected
 *     `class TestFoo` renamed to `class Foo`  pytest's python_classes no longer matches, so every
 *                                             test in it vanishes silently — this one is invisible to
 *                                             a per-FILE count too, because the file's other tests
 *                                             still report
 *     a file renamed off `test_*.py`          collected by nothing; the walk here reads EVERY `.py`
 *                                             under tests/ for exactly this reason
 *
 * The scan is deliberately WIDER than pytest's own collection rules — every function in every class,
 * prefixed or not — so a test pytest would not collect is RED here rather than silently absent, and a
 * method of a `Test*` class renamed OFF the `test` prefix is a public method that reported no verdict
 * ({@link HELPERS}), which closes the hole php closes with `collectible`/PROVIDERS.
 *
 * NOT caught, and it falls GREEN: a MODULE-LEVEL function renamed off the `test` prefix. pytest collects
 * a module-level test by that prefix ALONE — there is no enclosing `Test*` class to mark it — so `def
 * test_x` renamed to `def x` at module scope is indistinguishable from a helper, to this walk and to
 * pytest alike. php does not share this hole because it has no module-level tests; here it is the residual
 * (the class-method version above is closed), and LIVE_TESTS is the deletion backstop for the live legs.
 *
 * What a source scan structurally CANNOT catch is a test that has been DELETED: it is missing from the
 * scan too. That is what {@link LIVE_TESTS} is for, and only the live-DB legs are listed — a
 * whole-suite inventory would need editing every time anyone adds a test, and a count floor is
 * defeated by deleting one test and adding another. `check-reachable-test-gates.mjs` does not cover
 * this either: all four live files read the SAME `LITEDBMODEL_TX_ISOLATION`, so deleting one leaves
 * its dead-declaration clause green.
 *
 * It is red when any of the following holds, and prints its green line only when none does:
 *
 *   - a gate `livedb-gates.env` declares is not open in this process — checked before anything runs;
 *   - pytest could not be started, or was killed by a signal;
 *   - pytest wrote no report at all: the run never got as far as collecting;
 *   - a failure or an ERROR (a collection error is an error, not a failure, and the terse summary
 *     line is the only other place it appears);
 *   - more skips than {@link SKIP_BUDGET} — each one NAMED;
 *   - a test the tree declares that reported NO verdict: it did not run;
 *   - a verdict for a test the tree does not declare. The scan is then wrong, and a rule built on a
 *     wrong scan passes vacuously; that must be loud, not silent;
 *   - `LIVE_TESTS` disagreeing with the tree in EITHER direction: a listed leg gone (deleted or
 *     renamed), or a new live leg not listed, so it would go unprotected;
 *   - no test reporting a verdict at all: the suite never ran;
 *   - pytest exiting non-zero for a reason none of the above explains. Unmodelled ⇒ red.
 *
 * Then PHASE 2, at the bottom of this file: the live legs are re-run against a database that is NOT
 * THERE, and a leg that PASSES anyway never dialled one — an outcome cannot otherwise tell a real
 * query from an empty body, since both pass.
 *
 * Every live leg must FAIL there except the ones named in OFFLINE_CHECKS: tests that live in a gated FILE (so
 * they are in LIVE_TESTS) and touch no database server — the SQLite tests and the
 * tests on fake connections — which phase 2 requires to PASS instead.
 *
 * That split matters: a single allowance over the whole FILE would hide the ones that pass with no
 * server, so each is named one by one.
 *
 * Not proven, and it falls GREEN: that a leg asserted anything USEFUL about what it read. A body
 * reduced to a bare connect dials, so it satisfies both phases.
 */
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { assertGatesOpen, runOwned, mustHaveStarted, exitProblem, junitTestcases, report, UNREACHABLE } from './run-gate.mjs';
import { GATES_ENV, readsAGate } from './livedb-gates.mjs';

// @implements CI-1
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// @implements CI-1
const PY_DIR = join(ROOT, 'python');
/** `[tool.pytest.ini_options] testpaths` in python/pyproject.toml — the tree pytest is told to walk. */
// @implements CI-1
const TESTS_DIR = join(PY_DIR, 'tests');

/**
 * How many python tests may skip. ZERO: every live-DB leg is gated on a variable `livedb-gates.env`
 * declares and CI opens before the python step — so with the gates asserted open above and the stack
 * up, nothing has a reason to skip. Raising this is a decision about coverage, not a formality: name
 * the tests and why.
 */
// @implements CI-1
const SKIP_BUDGET = 0;

/**
 * The live-DB legs, by `<file>::<test>` — the tests that only mean anything with a real PG/MySQL
 * behind them, and the ones whose disappearance is invisible: a source scan cannot miss a test that
 * is not there.
 *
 * Derived, not guessed: these are exactly the tests declared in a `python/tests/**` file that reads a
 * `LITEDBMODEL_*` gate — the same file-level derivation go uses, so a gated FILE also brings in its tests that
 * need no server (OFFLINE_CHECKS). The check below is bidirectional against that derivation, so adding a live
 * leg without listing it here is red too.
 *
 * Removing a name is a decision about coverage, not a formality: say which test and why.
 */
// @implements CI-1
const LIVE_TESTS = [
  'test_close_all_pools_livedb.py::test_close_all_pools_ends_the_mysql_sessions',
  'test_close_all_pools_livedb.py::test_close_all_pools_ends_the_postgres_sessions',
  'test_conn_retry_livedb.py::test_tx_retry_after_admin_shutdown_postgres',
  'test_conn_retry_livedb.py::test_tx_retry_after_killed_pool_mysql',
  'test_conn_retry_livedb.py::test_tx_retry_after_killed_pool_postgres',
  'test_connection_routing.py::test_a_base_made_by_create_db_base_survives_later_set_configs',
  'test_connection_routing.py::test_a_ddl_statement_outside_a_transaction_goes_to_the_writer',
  'test_connection_routing.py::test_a_max_of_0_is_10_connections_or_no_limit',
  'test_connection_routing.py::test_a_read_after_a_raw_write_outside_a_transaction_goes_to_the_writer',
  'test_connection_routing.py::test_a_second_set_config_replaces_the_writer_of_the_first',
  'test_connection_routing.py::test_a_sqlite_connection_the_runtime_opens_has_foreign_keys_on',
  'test_connection_routing.py::test_a_standard_logger_hears_each_statement_and_its_failure',
  'test_connection_routing.py::test_a_standard_logger_set_in_set_config_hears_a_connection_that_failed_to_close',
  'test_connection_routing.py::test_a_statement_of_another_thread_waits_for_the_transaction_and_is_no_part_of_it_sqlite',
  'test_connection_routing.py::test_a_transaction_and_with_writer_outside_a_scope_are_scopes_by_themselves',
  'test_connection_routing.py::test_a_writer_config_without_a_driver_uses_the_driver_of_the_database',
  'test_connection_routing.py::test_acquire_failed_open_releases_the_slot_no_capacity_shrink',
  'test_connection_routing.py::test_acquire_wait_is_bounded_raises_timeout_not_hang',
  'test_connection_routing.py::test_acquire_wait_succeeds_when_a_connection_is_released_in_time',
  'test_connection_routing.py::test_asgi_concurrent_requests_use_separate_connections_and_rollback_is_isolated_sqlite',
  'test_connection_routing.py::test_asgi_connection_returns_when_the_client_disconnects',
  'test_connection_routing.py::test_build_routing_config_constructs_via_factory',
  'test_connection_routing.py::test_build_routing_config_empty_is_loud',
  'test_connection_routing.py::test_build_routing_config_separate_writer',
  'test_connection_routing.py::test_connect_timeout_reaches_both_drivers_connect',
  'test_connection_routing.py::test_create_db_base_keeps_two_databases_apart_sqlite',
  'test_connection_routing.py::test_create_db_base_takes_a_logger_and_leaves_the_logger_of_set_config',
  'test_connection_routing.py::test_idle_connection_is_closed_by_the_pool',
  'test_connection_routing.py::test_middleware_run_inside_a_scope_uses_its_connection_until_the_outer_end',
  'test_connection_routing.py::test_middleware_runs_on_a_model_of_a_database_of_create_db_base',
  'test_connection_routing.py::test_pool_connection_acquire_release_per_statement',
  'test_connection_routing.py::test_python_postgres_ssl_on_mysql_or_sqlite_fails_at_configuration',
  'test_connection_routing.py::test_postgres_startup_carries_the_statement_timeout_search_path_and_encoding',
  'test_connection_routing.py::test_readme_example_one_request_one_connection_and_it_returns_postgres',
  'test_connection_routing.py::test_registry_unknown_name_is_loud',
  'test_connection_routing.py::test_resolve_connection_config_defaults',
  'test_connection_routing.py::test_resolve_pool_named_db',
  'test_connection_routing.py::test_resolve_pool_read_reader_write_writer',
  'test_connection_routing.py::test_resolve_pool_with_writer_scope',
  'test_connection_routing.py::test_scope_after_a_write_and_a_transaction_reads_on_the_writer_connection',
  'test_connection_routing.py::test_scope_one_connection_for_parallel_threads_and_tasks_and_a_leftover_statement_sqlite',
  'test_connection_routing.py::test_scope_uses_one_connection_per_pool_and_returns_it_at_the_end_sqlite',
  'test_connection_routing.py::test_set_config_refuses_what_the_driver_cannot_honor',
  'test_connection_routing.py::test_the_timeout_of_set_config_and_connect_timeout_millis',
  'test_connection_routing.py::test_the_first_read_of_the_request_after_one_that_wrote_goes_to_the_reader_sqlite',
  'test_connection_routing.py::test_the_logger_reports_the_statements_sent_to_the_database',
  'test_connection_routing.py::test_what_a_driver_does_not_use_is_accepted_and_ignored',
  'test_connection_routing.py::test_with_writer_of_one_database_leaves_the_reads_of_another_on_its_reader',
  'test_connection_routing.py::test_with_writer_outside_a_scope_reads_the_writer_and_returns_its_connection',
  'test_connection_routing_livedb.py::test_a_mysql_connection_runs_its_set_statements_once_per_connection',
  'test_connection_routing_livedb.py::test_a_mysql_timestamp_is_read_in_the_session_time_zone_and_the_session_starts_on_the_global_one',
  'test_connection_routing_livedb.py::test_a_mysql_update_reports_the_rows_it_matched',
  'test_connection_routing_livedb.py::test_a_named_database_of_another_driver_takes_its_own_dialect_sqlite',
  'test_connection_routing_livedb.py::test_a_postgres_connection_carries_its_statement_timeout_from_startup',
  'test_connection_routing_livedb.py::test_a_postgres_driver_connection_carries_the_same_statement_timeout_as_a_configured_one',
  'test_connection_routing_livedb.py::test_c1_a_scope_that_used_the_writer_reads_from_it_to_its_end_and_the_next_starts_on_the_reader',
  'test_connection_routing_livedb.py::test_c1_concurrent_transactions_each_own_a_connection',
  'test_connection_routing_livedb.py::test_c1_pool_contention_waits_then_succeeds',
  'test_connection_routing_livedb.py::test_c1_reader_writer_split',
  'test_connection_routing_livedb.py::test_c1_the_writer_of_a_request_is_per_thread_live',
  'test_connection_routing_livedb.py::test_c1_with_writer_scope_postgres',
  'test_connection_routing_livedb.py::test_c2_missing_name_is_loud',
  'test_connection_routing_livedb.py::test_c2_multi_db_name_routing',
  'test_connection_routing_livedb.py::test_c2_named_db_tx_pin_takes_precedence_over_routing_mysql',
  'test_connection_routing_livedb.py::test_c3_connect_timeout_bounds_the_wait_for_a_free_connection',
  'test_connection_routing_livedb.py::test_c3_connect_timeout_zero_waits_without_limit',
  'test_connection_routing_livedb.py::test_c3_idle_connection_is_closed_on_the_server',
  'test_connection_routing_livedb.py::test_c3_max_pool_is_sole_cap_and_close',
  'test_connection_routing_livedb.py::test_c3_mysql_multibyte_charset_keeps_bound_value_as_data',
  'test_connection_routing_livedb.py::test_c3_pg_and_mysql_factories_end_to_end',
  'test_connection_routing_livedb.py::test_c3_query_timeout_fires_mysql',
  'test_connection_routing_livedb.py::test_c3_query_timeout_fires_pg',
  'test_connection_routing_livedb.py::test_c3_search_path_is_a_startup_value_and_the_writer_has_its_own',
  'test_connection_settings.py::test_a_connection_not_used_for_the_time_that_is_set_is_closed_sqlite',
  'test_connection_settings.py::test_a_request_waits_for_the_connections_of_the_writer_as_the_main_configuration_says_sqlite',
  'test_connection_settings.py::test_a_setting_the_writer_leaves_out_is_that_of_the_main_configuration',
  'test_connection_settings.py::test_the_logger_gets_each_statement_the_end_of_each_transaction_and_each_failure',
  'test_driver_cells.py::test_adjacent_big_numeric_parents_keep_their_own_children',
  'test_driver_cells.py::test_an_exact_number_is_its_text',
  'test_driver_cells.py::test_bytes_cell_decodes_strictly',
  'test_driver_cells.py::test_connection_values_mysql',
  'test_driver_cells.py::test_connection_values_postgres',
  'test_driver_cells.py::test_the_function_that_builds_a_row_is_made_once_for_each_set_of_column_names',
  'test_empty_lists_livedb.py::test_a_composite_key_relation_with_no_key_is_empty',
  'test_empty_lists_livedb.py::test_any_of_no_declared_type_takes_an_empty_list_against_an_integer_column',
  'test_empty_lists_livedb.py::test_the_functions_of_the_jsonb_operators_with_a_question_mark_run',
  'test_function_leaves.py::test_transaction_leaf_keeps_the_body_failure_pg',
  'test_function_leaves.py::test_transaction_leaf_options_keep_the_defaults',
  'test_function_leaves.py::test_transaction_leaf_retries_a_deadlock_mysql',
  'test_function_leaves.py::test_transaction_leaf_retries_a_deadlock_pg',
  'test_function_leaves.py::test_transaction_refuses_an_option_it_does_not_have',
  'test_function_leaves.py::test_with_writer_leaf_returns_the_body_value',
  'test_given_connection.py::test_a_connection_error_on_a_connection_given_is_not_retried',
  'test_given_connection.py::test_a_connection_of_another_database_is_refused',
  'test_given_connection.py::test_a_transaction_runs_on_a_connection_the_application_opened',
  'test_given_connection.py::test_a_transaction_runs_on_the_connection_acquired',
  'test_given_connection.py::test_inside_a_transaction_the_connection_is_that_of_the_transaction',
  'test_given_connection.py::test_the_pool_of_a_database',
  'test_large_volume_livedb.py::test_a_large_number_of_rows_and_of_values_on_mysql',
  'test_large_volume_livedb.py::test_a_large_number_of_rows_and_of_values_on_postgres',
  'test_hooks_corpus.py::test_a_hook',
  'test_hooks_corpus.py::test_a_hook_of_the_statements_sees_each_one_of_a_transaction_with_its_parameters',
  'test_method_hooks_livedb.py::test_a_condition_is_numbered_between_the_params_of_the_where_and_those_after_it',
  'test_method_hooks_livedb.py::test_a_create_hook_sees_the_model_and_the_number_of_rows_written',
  'test_method_hooks_livedb.py::test_a_delete_hook_adds_its_condition_to_the_write_and_to_the_keys_it_returns',
  'test_method_hooks_livedb.py::test_a_find_hook_adds_its_condition_to_the_last_part_of_a_statement_with_parts',
  'test_method_hooks_livedb.py::test_a_find_hook_adds_its_condition_where_the_where_of_the_statement_ends',
  'test_method_hooks_livedb.py::test_an_update_hook_adds_its_condition',
  'test_method_hooks_livedb.py::test_an_update_many_hook_adds_its_condition_next_to_the_default_filter',
  'test_method_hooks_livedb.py::test_the_execute_hook_does_not_see_the_read_of_the_keys_of_a_write',
  'test_method_hooks_livedb.py::test_the_kind_hooks_do_not_fire_on_a_relation_read',
  'test_middleware_livedb.py::test_d1_middleware_observes_runtime_begin_commit_of_real_transaction',
  'test_middleware_livedb.py::test_d1_middleware_observes_runtime_rollback_on_body_error',
  'test_middleware_livedb.py::test_d1_per_context_isolation_concurrent',
  'test_middleware_livedb.py::test_d1_red_tx_control_bypassing_seam_is_not_observed',
  'test_middleware_livedb.py::test_d3_query_method_hook_around_raw_query',
  'test_middleware_livedb.py::test_d1_red_without_registration_nothing_observed',
  'test_middleware_livedb.py::test_d3_logger_records_live_sql_params_timing',
  'test_middleware_livedb.py::test_d3_raw_query_gives_each_numbered_placeholder_its_value',
  'test_middleware_livedb.py::test_d3_raw_execute_through_seam_and_writer_routing_postgres',
  'test_middleware_livedb.py::test_raw_execute_of_a_write_that_starts_with_with',
  'test_mysql_bit_livedb.py::test_a_bit_column_past_64_bits_signed_is_read_as_the_value_it_holds',
  'test_mysql_bit_livedb.py::test_a_column_of_bytes_that_is_not_bit_fails',
  'test_mysql_bit_livedb.py::test_bit_columns_are_read_as_the_values_they_hold',
  'test_mysql_bit_livedb.py::test_bit_columns_are_written_as_the_values_given',
  'test_mysql_numbers_livedb.py::test_a_batch_and_a_list_keep_every_digit',
  'test_mysql_numbers_livedb.py::test_a_batch_with_nan_or_an_infinity_fails',
  'test_mysql_numbers_livedb.py::test_records_of_other_fields_keep_every_digit',
  'test_mysql_returning_livedb.py::test_mysql_raw_delete_returning_of_another_number_of_rows_than_read_fails',
  'test_mysql_returning_livedb.py::test_mysql_raw_delete_returning_outside_a_transaction_is_one',
  'test_mysql_returning_livedb.py::test_mysql_raw_returning',
  'test_mysql_returning_livedb.py::test_mysql_returning_bigint_key',
  'test_mysql_returning_livedb.py::test_mysql_returning_bulk_auto_inc',
  'test_mysql_returning_livedb.py::test_mysql_returning_composite_key',
  'test_mysql_returning_livedb.py::test_mysql_returning_delete_locked',
  'test_mysql_returning_livedb.py::test_mysql_returning_insert_id_is_the_stored_id',
  'test_mysql_returning_livedb.py::test_mysql_returning_insert_ignore',
  'test_mysql_returning_livedb.py::test_mysql_returning_key_only',
  'test_mysql_returning_livedb.py::test_mysql_returning_negative_insert_id',
  'test_mysql_returning_livedb.py::test_mysql_returning_update_by_key',
  'test_mysql_returning_livedb.py::test_mysql_returning_update_of_the_same_values',
  'test_mysql_returning_livedb.py::test_mysql_update_counts_matched_rows',
  'test_mysql_returning_livedb.py::test_mysql_write_returning_sql_reads_by_its_plan',
  'test_mysql_tls_livedb.py::test_a_writer_takes_what_writer_config_leaves_out',
  'test_mysql_tls_livedb.py::test_mysql_no_tls_setting_is_ignored',
  'test_mysql_tls_livedb.py::test_a_server_public_key_without_tls_turns_tls_off',
  'test_mysql_tls_livedb.py::test_an_empty_server_public_key_is_refused',
  'test_mysql_tls_livedb.py::test_only_false_turns_a_check_off',
  'test_mysql_tls_livedb.py::test_public_key_retrieval_is_refused_only_where_it_can_be',
  'test_mysql_tls_livedb.py::test_set_config_reads_the_mysql_fields',
  'test_mysql_tls_livedb.py::test_tls_checks_the_certificate',
  'test_mysql_tls_livedb.py::test_tls_client_certificate',
  'test_passthrough_livedb.py::test_a_passthrough_column_reads_as_text',
  'test_passthrough_livedb.py::test_a_write_that_returns_its_keys_reads_a_passthrough_key_as_text',
  'test_postgres_tls_livedb.py::test_the_connection_follows_pgsslmode',
  'test_request_requirements.py::test_a_connection_lost_at_the_commit_is_not_tried_again',
  'test_request_requirements.py::test_a_connection_that_was_given_is_not_replaced_when_it_breaks',
  'test_request_requirements.py::test_a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays',
  'test_request_requirements.py::test_a_transaction_of_another_database_ends_by_itself',
  'test_request_requirements.py::test_a_connection_that_broke_after_a_begin_of_the_application_is_free_for_another_thread',
  'test_request_requirements.py::test_a_transaction_the_application_left_open_ends_with_its_request',
  'test_request_requirements.py::test_on_sqlite_the_relations_the_transactions_and_the_raw_sql_use_one_connection',
  'test_request_requirements.py::test_statements_started_together_run_one_after_the_other_and_stay_out_of_a_transaction',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_connects_over_tls_only',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_fails_on_a_server_without_tls',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_checks_the_certificate_and_the_name',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_without_a_ca_checks_against_the_roots_of_the_environment',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_without_a_ca_fails_without_a_default_ca_file',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_only_false_turns_a_check_off',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_comes_before_pgsslmode',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_writer_config_takes_it',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_unknown_key_fails',
  'test_text_keys_livedb.py::test_a_statement_with_numbered_placeholders_takes_its_values_by_number',
  'test_text_keys_livedb.py::test_text_columns_are_keys_and_values',
  'test_pg_bit_livedb.py::test_postgres_bit_columns_are_read_as_the_values_they_hold',
  'test_pg_bit_livedb.py::test_postgres_bits_of_raw_sql_are_their_digits',
  'test_pg_bit_livedb.py::test_postgres_bits_that_are_no_number_fail_where_one_is_declared',
  'test_text_keys_livedb.py::test_a_number_compared_with_a_text_is_sent_as_the_text_javascript_has_of_it',
  'test_request_requirements.py::test_a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given',
  'test_request_requirements.py::test_a_duplicate_key_is_not_tried_again',
  'test_request_requirements.py::test_a_list_in_place_of_one_value_fails_before_a_statement_and_writes_no_row',
  'test_request_requirements.py::test_a_read_and_its_relations_give_instances_of_the_declared_classes',
  'test_request_requirements.py::test_a_write_whose_connection_is_lost_is_not_sent_again',
  'test_request_requirements.py::test_a_request_takes_the_connections_it_uses_and_gives_them_back',
  'test_request_requirements.py::test_a_procedure_that_saved_a_part_and_failed_is_not_called_again',
  'test_request_requirements.py::test_a_select_with_into_reaches_the_writer',
  'test_request_requirements.py::test_raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write',
  'test_request_requirements.py::test_a_row_read_again_is_as_it_is_now',
  'test_request_requirements.py::test_a_relation_is_as_it_is_now_when_it_is_read_again',
  'test_request_requirements.py::test_a_row_read_with_for_update_is_locked_until_the_transaction_ends',
  'test_request_requirements.py::test_a_row_read_with_for_share_is_shared_with_another_read_and_a_write_of_it_waits',
  'test_request_requirements.py::test_a_write_returns_nothing_unless_it_is_asked',
  'test_request_requirements.py::test_raw_sql_sets_and_releases_a_savepoint',
  'test_request_requirements.py::test_a_middleware_is_given_the_write_mysql_is_sent_without_returning',
  'test_request_requirements.py::test_a_failure_holds_neither_the_statement_nor_its_values',
  'test_request_requirements.py::test_a_lock_is_refused_at_once_in_a_transaction_that_has_read_on_sqlite',
  'test_request_requirements.py::test_a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not',
  'test_request_requirements.py::test_text_goes_in_utf8_whatever_encoding_the_database_gives_its_clients',
  'test_request_requirements.py::test_a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved',
  'test_request_requirements.py::test_a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open',
  'test_request_requirements.py::test_a_write_outside_a_transaction_fails_and_sends_nothing',
  'test_request_requirements.py::test_another_connection_sees_the_rows_of_a_transaction_from_its_commit_on',
  'test_request_requirements.py::test_once_the_writer_was_used_the_reads_of_the_request_go_to_it',
  'test_request_requirements.py::test_sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in',
  'test_request_requirements.py::test_a_generated_read_keeps_each_value_under_its_name_when_the_columns_move',
  'test_request_requirements.py::test_the_reads_go_on_while_columns_are_added_and_dropped',
  'test_request_requirements.py::test_the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection',
  'test_request_requirements.py::test_the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets',
  'test_request_requirements.py::test_the_writes_of_an_inner_transaction_go_when_the_outer_one_fails',
  'test_request_requirements.py::test_two_requests_at_the_same_time_are_apart',
  'test_request_requirements.py::test_a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing',
  'test_request_requirements.py::test_a_write_and_the_reads_of_what_it_wrote_go_to_the_writer_in_the_transaction',
  'test_request_requirements.py::test_with_rollback_only_the_value_is_given_and_no_write_is_kept',
  'test_request_requirements.py::test_a_request_of_a_web_server_is_a_scope',
  'test_request_requirements.py::test_sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own',
  'test_request_requirements.py::test_two_databases_have_connections_and_transactions_of_their_own',
  'test_request_requirements.py::test_a_relation_to_a_model_of_another_database_gives_its_rows',
  'test_request_requirements.py::test_a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows',
  'test_request_requirements.py::test_a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again',
  'test_broken_connections.py::test_a_connection_is_used_again_after_a_statement_over_its_time_failed',
  'test_broken_connections.py::test_a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it',
  'test_broken_connections.py::test_a_connection_that_broke_while_nobody_used_it_is_not_the_one_of_the_next_request',
  'test_broken_connections.py::test_connections_that_broke_together_fail_no_later_request_of_a_statement_that_is_not_sent_again',
  'test_transaction_end.py::test_a_commit_that_a_middleware_does_not_pass_on_is_no_success',
  'test_transaction_end.py::test_a_statement_after_the_end_of_its_transaction_fails_and_is_not_sent',
  'test_transaction_end.py::test_a_transaction_with_a_statement_that_has_not_finished_fails_and_saves_nothing',
  'test_request_requirements.py::test_a_function_that_saved_a_part_and_handled_a_deadlock_after_it_is_not_run_again',
  'test_request_requirements.py::test_a_function_that_saved_its_writes_itself_is_not_run_again',
  'test_request_requirements.py::test_after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one',
  'test_transaction_control_middleware.py::test_the_failure_of_the_commit_is_raised_when_the_middleware_hides_it',
  'test_transaction_control_middleware.py::test_what_a_middleware_does_with_a_statement_of_the_transaction',
  'test_transaction_rolled_back.py::test_mysql_deadlock_fails_saves_nothing_and_the_connection_goes_on',
  'test_transaction_rolled_back.py::test_postgres_commit_answered_rollback_fails_and_saves_nothing',
  'test_transaction_rolled_back.py::test_sqlite_exception_right_after_begin_does_not_leave_the_transaction_open',
  'test_transaction_rolled_back.py::test_sqlite_statement_that_ended_the_transaction_fails_and_saves_nothing',
  'test_tx_boundary_livedb.py::test_tx_boundary_mysql',
  'test_tx_boundary_livedb.py::test_tx_boundary_postgres',
];

/**
 * Public, non-fixture methods of a `Test*` class that pytest does NOT collect as tests, with what they
 * are — the php gate's PROVIDERS, in python's clothes. Empty because every test in this tree is a
 * module-level function (no `Test*` class holds a non-test public method), but the allowlist has to
 * EXIST for the rename check to be absolute: a public method of a test class is a test or is named here.
 *
 * BIDIRECTIONAL: an entry that is now collected AS a test, or is no longer a public method of a `Test*`
 * class, is stale and red — so it cannot go on excusing a method that stopped being a helper.
 */
// @implements CI-1
const HELPERS = [];

/**
 * Every function/method the tree declares, as `[<file::Class…::name>, inTestClass, prefixed, excluded]`,
 * asked of Python's own `ast` rather than of a regex — the php gate's shape, so both close the same hole.
 *
 * EVERY `.py` under tests/ is walked, and EVERY function/method is reported — prefixed or NOT, in a class
 * or at module level. Reporting the prefix-LESS ones is what lets the rename hole close: a method of a
 * `Test*` class renamed OFF the `test` prefix (so pytest stops collecting it) used to vanish from a walk
 * that also selected on the prefix, both going blind together. Now such a method is a public method of a
 * class pytest collects from that reported no verdict — RED — exactly as php flags a public method of a
 * TestCase subclass that phpunit did not collect (`collectible`/PROVIDERS there, `collectible`/HELPERS here).
 *
 *   inTestClass  the enclosing class is named `Test*` — pytest's own `python_classes`, the marker that
 *                a method here is a test unless it is plainly a fixture or helper (below). Module-level
 *                functions carry `false`: pytest collects a module-level test by the `test_` prefix
 *                ALONE, so a bare `def foo` there is indistinguishable from a helper — the one form
 *                neither this nor pytest can tell from a renamed test (stated in the green line).
 *   prefixed     the name starts with `test` — what pytest collects on, and what `declared` is built from.
 *   excluded     a leading `_`, a dunder, or a `fixture`/`staticmethod`/`classmethod`/`property`
 *                decorator: a member of a test class that is legitimately not one of its tests.
 */
// @implements CI-1
const AST_WALK = `
import ast, json, os, sys
root = sys.argv[1]
out = []

def excluded(fn):
    if fn.name.startswith("_"):
        return True
    for d in fn.decorator_list:
        base = d.func if isinstance(d, ast.Call) else d
        leaf = base.attr if isinstance(base, ast.Attribute) else getattr(base, "id", "")
        if leaf in ("fixture", "staticmethod", "classmethod", "property"):
            return True
    return False

def walk(node, rel, prefix, in_test_class):
    for child in node.body:
        if isinstance(child, ast.ClassDef):
            walk(child, rel, prefix + [child.name], child.name.startswith("Test"))
        elif isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out.append(["::".join([rel] + prefix + [child.name]), in_test_class, child.name.startswith("test"), excluded(child)])

for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = [d for d in dirnames if not d.startswith(".") and d != "__pycache__"]
    for name in sorted(filenames):
        if not name.endswith(".py"):
            continue
        path = os.path.join(dirpath, name)
        with open(path, encoding="utf-8") as fh:
            source = fh.read()
        rel = os.path.relpath(path, root).replace(os.sep, "/")
        walk(ast.parse(source, filename=path), rel, [], False)

json.dump(out, sys.stdout)
`;

// @implements CI-1
const enumeration = mustHaveStarted(
  await runOwned('python3', ['-c', AST_WALK, TESTS_DIR], { cwd: PY_DIR }),
  'python3 -c <ast walk>',
);
// @implements CI-1
if (enumeration.exit !== 0) {
  console.error(`\n❌ the \`ast\` walk of ${relative(ROOT, TESTS_DIR)} exited ${enumeration.exit} — nothing below can be checked against a tree it failed to read.`);
  process.exit(1);
}
/**
 * Every `[label, inTestClass, prefixed, excluded]` the walk found.
 *   declared    the `test*`-prefixed ones — what pytest collects, checked for a verdict each (`neverRan`).
 *   collectible the public, non-fixture methods of a `Test*` class, prefixed OR not — what CLOSES the
 *               rename hole: each must be collected by pytest or named in {@link HELPERS}, exactly as
 *               php requires a public method of a TestCase subclass to be collected or in PROVIDERS.
 */
// @implements CI-1
const reflected = JSON.parse(enumeration.stdout);
// @implements CI-1
const declared = new Set(reflected.filter(([, , prefixed]) => prefixed).map(([label]) => label));
// @implements CI-1
const collectible = reflected.filter(([, inTestClass, , excluded]) => inTestClass && !excluded).map(([label]) => label);
// @implements CI-1
const files = new Set([...declared].map((l) => l.split('::')[0]));
/** Live legs as the TREE has them now, for the bidirectional check against `LIVE_TESTS`. */
// @implements CI-1
const liveInTree = new Set(
  [...declared].filter((l) => readsAGate(readFileSync(join(TESTS_DIR, l.split('::')[0]), 'utf8'))),
);

// @implements CI-1
assertGatesOpen('python');

/**
 * How long the whole suite may take before this gate gives up on it.
 *
 * Not a formality: with the gates OPEN and no database reachable, a leg that waits for a connection without a bound blocks
 * FOREVER (#225), and `npm run py:test` would not return at all.
 * A gate that hangs is worse than one that fails: CI waits out its own job timeout with no diagnosis.
 * Ten minutes is far above the suite's real cost (~12s offline, minutes with the live stack).
 */
// @implements CI-1
const PHASE1_TIMEOUT_MS = 10 * 60_000;

// @implements CI-1
const junit = join(mkdtempSync(join(tmpdir(), 'litedbmodel-pytest-')), 'junit.xml');
// @implements CI-1
const label = 'python3 -m pytest';
// @implements CI-1
const run = mustHaveStarted(
  await runOwned('python3', ['-m', 'pytest', '-q', `--junitxml=${junit}`], {
    cwd: PY_DIR,
    stdout: 'inherit',
    timeoutMs: PHASE1_TIMEOUT_MS,
  }),
  label,
);

// @implements CI-1
const problems = [];
// @implements CI-1
if (run.timedOut) {
  problems.push(
    `\`${label}\` was still running after ${PHASE1_TIMEOUT_MS / 60000} minutes and was killed, so the suite reported nothing to check. A leg that HANGS is not a leg that passed:\n` +
      `      With the gates open and no database reachable, a leg that waits for a connection without a bound blocks forever\n` +
      `      (#225). Bring the stack up: npm run docker:livedb:up`,
  );
  report(problems, '');
}
if (!existsSync(junit)) {
  problems.push(
    `pytest wrote no ${relative(ROOT, junit)} — it never got as far as collecting, so the run reported nothing at all. (exit ${run.exit})`,
  );
  report(problems, '');
}

// @implements CI-1
const cases = junitTestcases(readFileSync(junit, 'utf8'));

/**
 * A junit testcase back to the `<file>::<Class…>::<name>` the tree declares.
 *
 * `classname` is the dotted path from pytest's rootdir (`python/`) — `tests.test_tx_options`, or
 * `tests.test_x.TestY` for a class — and `name` carries the parametrisation, `test_foo[postgres]`.
 * Which of the dotted components are the MODULE is decided against the files the walk above found,
 * not by guessing at the last dot: a nested `tests/sub/test_x.py` is `tests.sub.test_x`, and a class
 * adds a component that looks exactly the same.
 */
// @implements CI-1
function labelOf({ attributes: { classname = '', name = '' } }) {
  const parts = classname.split('.');
  for (let k = parts.length; k > 0; k--) {
    const file = `${parts.slice(1, k).join('/')}.py`;
    if (files.has(file)) return [file, ...parts.slice(k), name.replace(/\[.*$/, '')].join('::');
  }
  return `${classname}::${name.replace(/\[.*$/, '')}`;
}

// @implements CI-1
const verdicts = new Map();
// @implements CI-1
for (const c of cases) {
  const l = labelOf(c);
  if (!verdicts.has(l)) verdicts.set(l, []);
  verdicts.get(l).push(c);
}
// @implements CI-1
const counted = (outcome) => cases.filter((c) => c.outcome === outcome);
// @implements CI-1
const [passed, failed, errored, skipped] = [counted('passed'), counted('failed'), counted('error'), counted('skipped')];
// @implements CI-1
const named = (rows) => rows.map((c) => `      ${labelOf(c)}`).join('\n');
// @implements CI-1
const list = (names) => names.map((n) => `      ${n}`).join('\n');

// @implements CI-1
const neverRan = [...declared].filter((l) => !verdicts.has(l)).sort();
// @implements CI-1
const unscanned = [...verdicts.keys()].filter((l) => !declared.has(l)).sort();
// @implements CI-1
const uncollected = collectible.filter((l) => !verdicts.has(l) && !HELPERS.includes(l)).sort();
// @implements CI-1
const staleHelpers = HELPERS.filter((l) => !collectible.includes(l) || verdicts.has(l)).sort();
// @implements CI-1
const liveGone = LIVE_TESTS.filter((n) => !liveInTree.has(n));
// @implements CI-1
const liveUnlisted = [...liveInTree].filter((n) => !LIVE_TESTS.includes(n)).sort();

// @implements CI-1
console.log(
  `pytest: ${passed.length} passed, ${failed.length} failed, ${errored.length} errored, ${skipped.length} skipped ` +
    `(${cases.length} testcases from ${declared.size} declared tests)`,
);

// @implements CI-1
if (failed.length > 0) problems.push(`${failed.length} python test(s) FAILED:\n` + named(failed));
if (errored.length > 0) {
  problems.push(
    `${errored.length} python test(s) ERRORED:\n` +
      named(errored) +
      `\n\n      An error is not a failure: a collection error, a fixture that raised, a module that\n` +
      `      would not import all land here, and the counts above are only of what got as far as running.`,
  );
}
if (skipped.length > SKIP_BUDGET) {
  problems.push(
    `${skipped.length} python test(s) SKIPPED, budget ${SKIP_BUDGET}. A skipped test is not a passing test:\n` +
      named(skipped) +
      `\n\n      The gates were open, so this is not a closed gate — bring the stack up and re-run:\n` +
      `      npm run docker:livedb:up`,
  );
}
if (neverRan.length > 0) {
  problems.push(
    `${neverRan.length} python test(s) the tree DECLARES reported no verdict — they did not run, and a suite that shrank reports no skips:\n` +
      list(neverRan) +
      `\n\n      An ambient PYTEST_ADDOPTS filter, a narrowed \`testpaths\`, a file renamed off\n` +
      `      \`test_*.py\` and a \`Test*\` class renamed so pytest stops collecting it all look exactly\n` +
      `      like this.`,
  );
}
if (unscanned.length > 0) {
  problems.push(
    `${unscanned.length} python test(s) reported a verdict that the \`ast\` walk of ${relative(ROOT, TESTS_DIR)} never found. The walk is wrong — and the check above is only as strong as the walk, so a broken walk passes it vacuously:\n` +
      list(unscanned),
  );
}
if (uncollected.length > 0) {
  problems.push(
    `${uncollected.length} public method(s) of a \`Test*\` class were NOT COLLECTED by pytest and are not named in HELPERS:\n` +
      list(uncollected) +
      `\n\n      A public, non-fixture method of a test class is a test pytest runs or a helper named in\n` +
      `      HELPERS. This is what catches a method renamed OFF the \`test\` prefix inside a test class —\n` +
      `      pytest stops collecting it and a prefix-based walk stops seeing it, both at once — exactly\n` +
      `      the hole php's \`collectible\`/PROVIDERS check closes.`,
  );
}
if (staleHelpers.length > 0) {
  problems.push(
    `${staleHelpers.length} entry/entries in HELPERS no longer describe a helper — the method is gone, is no longer a public method of a \`Test*\` class, or is now COLLECTED as a test:\n` +
      list(staleHelpers),
  );
}
if (liveGone.length > 0) {
  problems.push(
    `${liveGone.length} test(s) listed in LIVE_TESTS are no longer live legs in the tree — deleted, renamed, or no longer in a file that reads a LITEDBMODEL_* gate:\n` +
      list(liveGone) +
      `\n\n      Nothing else notices this. A source scan cannot miss a test that is not there, and the\n` +
      `      four live files read the SAME LITEDBMODEL_TX_ISOLATION, so the declaration in\n` +
      `      ${GATES_ENV} stays alive and check-reachable-test-gates.mjs stays green.`,
  );
}
if (liveUnlisted.length > 0) {
  problems.push(
    `${liveUnlisted.length} live-DB test(s) exist under python/tests but are not in LIVE_TESTS, so deleting them would be silent. List them:\n` +
      list(liveUnlisted),
  );
}
if (cases.length === 0) problems.push('pytest reported no testcases at all — the suite never ran.');
exitProblem(run, label, problems);

// ── PHASE 2: the live legs really DIAL a database ───────────────────────────────────────────────────
//
// Everything above reads the OUTCOME of a run against a live server, and an outcome cannot distinguish a
// leg that queried the database from a leg whose body is empty: both pass. So the live legs are re-run
// against a database that is NOT THERE, with the gates still open. A leg that dials must FAIL or ERROR;
// one that PASSES never touched a server.
//
// The OFFLINE_CHECKS live in a gated file and need no database server, so they are required to pass the
// unreachable run rather than fail it. Every other live leg dials and must FAIL or ERROR there.
// @implements CI-1
const OFFLINE_CHECKS = [
  'test_connection_routing.py::test_a_base_made_by_create_db_base_survives_later_set_configs',
  'test_connection_routing.py::test_a_ddl_statement_outside_a_transaction_goes_to_the_writer',
  'test_connection_routing.py::test_a_max_of_0_is_10_connections_or_no_limit',
  'test_connection_routing.py::test_a_read_after_a_raw_write_outside_a_transaction_goes_to_the_writer',
  'test_connection_routing.py::test_a_second_set_config_replaces_the_writer_of_the_first',
  'test_connection_routing.py::test_a_sqlite_connection_the_runtime_opens_has_foreign_keys_on',
  'test_connection_routing.py::test_a_standard_logger_hears_each_statement_and_its_failure',
  'test_connection_routing.py::test_a_standard_logger_set_in_set_config_hears_a_connection_that_failed_to_close',
  'test_connection_routing.py::test_a_statement_of_another_thread_waits_for_the_transaction_and_is_no_part_of_it_sqlite',
  'test_connection_routing.py::test_a_transaction_and_with_writer_outside_a_scope_are_scopes_by_themselves',
  'test_connection_routing.py::test_a_writer_config_without_a_driver_uses_the_driver_of_the_database',
  'test_connection_routing.py::test_acquire_failed_open_releases_the_slot_no_capacity_shrink',
  'test_connection_routing.py::test_acquire_wait_is_bounded_raises_timeout_not_hang',
  'test_connection_routing.py::test_acquire_wait_succeeds_when_a_connection_is_released_in_time',
  'test_connection_routing.py::test_asgi_concurrent_requests_use_separate_connections_and_rollback_is_isolated_sqlite',
  'test_connection_routing.py::test_asgi_connection_returns_when_the_client_disconnects',
  'test_connection_routing.py::test_build_routing_config_constructs_via_factory',
  'test_connection_routing.py::test_build_routing_config_empty_is_loud',
  'test_connection_routing.py::test_build_routing_config_separate_writer',
  'test_connection_routing.py::test_connect_timeout_reaches_both_drivers_connect',
  'test_connection_routing.py::test_create_db_base_keeps_two_databases_apart_sqlite',
  'test_connection_routing.py::test_create_db_base_takes_a_logger_and_leaves_the_logger_of_set_config',
  'test_connection_routing.py::test_idle_connection_is_closed_by_the_pool',
  'test_connection_routing.py::test_middleware_run_inside_a_scope_uses_its_connection_until_the_outer_end',
  'test_connection_routing.py::test_middleware_runs_on_a_model_of_a_database_of_create_db_base',
  'test_connection_routing.py::test_pool_connection_acquire_release_per_statement',
  'test_connection_routing.py::test_python_postgres_ssl_on_mysql_or_sqlite_fails_at_configuration',
  'test_connection_routing.py::test_postgres_startup_carries_the_statement_timeout_search_path_and_encoding',
  'test_connection_routing.py::test_registry_unknown_name_is_loud',
  'test_connection_routing.py::test_resolve_connection_config_defaults',
  'test_connection_routing.py::test_resolve_pool_named_db',
  'test_connection_routing.py::test_resolve_pool_read_reader_write_writer',
  'test_connection_routing.py::test_resolve_pool_with_writer_scope',
  'test_connection_routing.py::test_scope_after_a_write_and_a_transaction_reads_on_the_writer_connection',
  'test_connection_routing.py::test_scope_one_connection_for_parallel_threads_and_tasks_and_a_leftover_statement_sqlite',
  'test_connection_routing.py::test_scope_uses_one_connection_per_pool_and_returns_it_at_the_end_sqlite',
  'test_connection_routing.py::test_set_config_refuses_what_the_driver_cannot_honor',
  'test_connection_routing.py::test_the_timeout_of_set_config_and_connect_timeout_millis',
  'test_connection_routing.py::test_the_first_read_of_the_request_after_one_that_wrote_goes_to_the_reader_sqlite',
  'test_connection_routing.py::test_the_logger_reports_the_statements_sent_to_the_database',
  'test_connection_routing.py::test_what_a_driver_does_not_use_is_accepted_and_ignored',
  'test_connection_routing.py::test_with_writer_of_one_database_leaves_the_reads_of_another_on_its_reader',
  'test_connection_routing.py::test_with_writer_outside_a_scope_reads_the_writer_and_returns_its_connection',
  'test_connection_settings.py::test_a_connection_not_used_for_the_time_that_is_set_is_closed_sqlite',
  'test_connection_settings.py::test_a_request_waits_for_the_connections_of_the_writer_as_the_main_configuration_says_sqlite',
  'test_driver_cells.py::test_adjacent_big_numeric_parents_keep_their_own_children',
  'test_driver_cells.py::test_an_exact_number_is_its_text',
  'test_driver_cells.py::test_bytes_cell_decodes_strictly',
  'test_driver_cells.py::test_the_function_that_builds_a_row_is_made_once_for_each_set_of_column_names',
  'test_function_leaves.py::test_transaction_leaf_options_keep_the_defaults',
  'test_function_leaves.py::test_transaction_refuses_an_option_it_does_not_have',
  'test_function_leaves.py::test_with_writer_leaf_returns_the_body_value',
  'test_mysql_tls_livedb.py::test_a_server_public_key_without_tls_turns_tls_off',
  'test_mysql_tls_livedb.py::test_an_empty_server_public_key_is_refused',
  'test_mysql_tls_livedb.py::test_only_false_turns_a_check_off',
  'test_request_requirements.py::test_on_sqlite_the_relations_the_transactions_and_the_raw_sql_use_one_connection',
  'test_request_requirements.py::test_a_lock_is_refused_at_once_in_a_transaction_that_has_read_on_sqlite',
  'test_postgres_ssl_livedb.py::test_python_postgres_ssl_unknown_key_fails',
  'test_transaction_rolled_back.py::test_sqlite_exception_right_after_begin_does_not_leave_the_transaction_open',
  'test_transaction_rolled_back.py::test_sqlite_statement_that_ended_the_transaction_fails_and_saves_nothing',
];
// @implements CI-1
const nodeId = (l) => `tests/${l}`;
// @implements CI-1
if (problems.length === 0) {
  const dialling = LIVE_TESTS.filter((l) => !OFFLINE_CHECKS.includes(l));
  /** One phase-2 run: the ids, the report it wrote, and whether our own timeout killed it. */
  const rerun = async (ids, timeoutMs) => {
    const out = join(mkdtempSync(join(tmpdir(), 'litedbmodel-pytest-p2-')), 'junit.xml');
    const r = mustHaveStarted(
      await runOwned('python3', ['-m', 'pytest', '-q', `--junitxml=${out}`, ...ids.map(nodeId)], {
        cwd: PY_DIR,
        stdout: 'inherit',
        env: UNREACHABLE,
        timeoutMs,
      }),
      `${label} (unreachable database)`,
    );
    const verdicts = new Map();
    if (existsSync(out)) for (const c of junitTestcases(readFileSync(out, 'utf8'))) verdicts.set(labelOf(c), c.outcome);
    return { ...r, verdicts };
  };

  const p2 = await rerun([...dialling, ...OFFLINE_CHECKS], undefined);
  const passedWithoutServer = dialling.filter((l) => p2.verdicts.get(l) === 'passed');
  const noVerdict = [...dialling, ...OFFLINE_CHECKS].filter((l) => !p2.verdicts.has(l));
  const misclassified = OFFLINE_CHECKS.filter((l) => p2.verdicts.has(l) && p2.verdicts.get(l) !== 'passed');
  if (passedWithoutServer.length > 0) {
    problems.push(
      `${passedWithoutServer.length} live-DB leg(s) PASSED with no database behind them (${UNREACHABLE.TEST_DB_HOST}:${UNREACHABLE.TEST_DB_PORT} refuses every connection). A leg that passes without a server never dialled one, so its green above says nothing about a live database:\n` +
        list(passedWithoutServer) +
        `\n\n      An emptied body, a removed assertion block, or a connect that is never made all look\n` +
        `      exactly like this. The other ${dialling.length - passedWithoutServer.length} failed as they should.`,
    );
  }
  if (noVerdict.length > 0) {
    problems.push(
      `${noVerdict.length} live-DB leg(s) reported NO verdict from the unreachable-database run, so nothing was learned about them — a set of node ids that matches nothing passes this check vacuously:\n` +
        list(noVerdict),
    );
  }

  if (misclassified.length > 0) {
    problems.push(
      `${misclassified.length} test(s) named in OFFLINE_CHECKS did NOT pass against an unreachable database, so they are not offline checks after all:\n` +
        list(misclassified) +
        `\n\n      An entry there excuses a test from the "must not pass without a server" rule. One that\n` +
        `      needs a server must be removed from the list, not excused by it.`,
    );
  }
  const stale = OFFLINE_CHECKS.filter((l) => !LIVE_TESTS.includes(l));
  if (stale.length > 0) {
    problems.push(`${stale.length} entry/entries in OFFLINE_CHECKS are not in LIVE_TESTS, so they excuse nothing. Remove them:\n` + list(stale));
  }

  console.log(
    `phase 2: ${dialling.length} live leg(s) re-run against ${UNREACHABLE.TEST_DB_HOST}:${UNREACHABLE.TEST_DB_PORT}, none passed; ${OFFLINE_CHECKS.length} offline checks passed there as they must`,
  );
}

// @implements CI-1
report(
  problems,
  `✅ the live-DB gates ${GATES_ENV} declares were OPEN in this process before pytest started; each of the ` +
    `${declared.size} tests\n` +
    `   the tree declares (Python's own \`ast\`, every .py under python/tests, every \`test*\` in any class)\n` +
    `   reported a verdict in pytest's own --junitxml report — and every public method of a \`Test*\` class was\n` +
    `   collected or named in HELPERS, so a method renamed off the \`test\` prefix is red — and every one of the ${cases.length} testcases was a pass\n` +
    `   (${skipped.length} skipped, budget ${SKIP_BUDGET}); all ${LIVE_TESTS.length} live-DB legs listed in LIVE_TESTS are still present in the tree.\n` +
    `   ${LIVE_TESTS.length - OFFLINE_CHECKS.length} of those legs were then re-run against an UNREACHABLE database (${UNREACHABLE.TEST_DB_HOST}:${UNREACHABLE.TEST_DB_PORT}) and NONE passed —\n` +
    `   so each really dials a server rather than passing on an empty body. The ${OFFLINE_CHECKS.length} in OFFLINE_CHECKS were\n` +
    `   required to PASS there instead (they need no database server).\n` +
    `   Not proven, and it falls GREEN: that a leg ASSERTED anything useful about what it read. A body\n` +
    `   reduced to a bare connect dials, so it satisfies both phases.`,
);
