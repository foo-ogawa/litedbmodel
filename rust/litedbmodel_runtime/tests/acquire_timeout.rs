//! How long the test runner waits for a connection. No database is needed: the port refuses every connection, and the
//! pool of MySQL tries again until its wait is over. The only test of its file, since the environment is of the process.

#![cfg(feature = "livedb")]

use std::time::{Duration, Instant};

use litedbmodel_runtime::{Driver, MysqlDriver};

// @verifies CONF-12
#[test]
fn the_variable_of_the_test_runner_is_the_wait_for_a_connection() {
    let waited = |seconds: &str| {
        std::env::set_var("LITEDBMODEL_ACQUIRE_TIMEOUT_SECS", seconds);
        let start = Instant::now();
        let read =
            MysqlDriver::connect("mysql://nobody:none@127.0.0.1:1/none").and_then(|driver| {
                let read = driver.prepare("SELECT 1").all(&[]);
                read.map(|_| ())
            });
        std::env::remove_var("LITEDBMODEL_ACQUIRE_TIMEOUT_SECS");
        assert!(read.is_err(), "nothing answers on the port");
        start.elapsed()
    };
    // The wait of an application is 30 seconds.
    let one = waited("1");
    assert!(one >= Duration::from_millis(900), "1 second: {one:?}");
    assert!(one < Duration::from_secs(3), "1 second: {one:?}");
    let three = waited("3");
    assert!(three >= Duration::from_millis(2900), "3 seconds: {three:?}");
    assert!(three < Duration::from_secs(10), "3 seconds: {three:?}");
}
