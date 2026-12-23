//! The functions of this crate for code that is not async: each calls the async one, and waits for it.
//!
//! ```ignore
//! let users = blocking::run(&ctx, find_users())?;              // a generated function
//! blocking::transaction(&ctx, dialect, &options, |tx| {
//!     blocking::run(tx, create_user(email, name))?;
//!     Ok(())
//! })?;
//! let rows = blocking::wait(raw_query(&ctx, sql, &params))??;  // any other async function
//! ```

use crate::driver::Native;
use crate::errors::SqlFailure;
use crate::exec_context::{with_ambient_context, ExecutionContext, TxError};
use crate::tx_options::{Dialect, TransactionOptions};
use std::future::Future;
use std::pin::pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll, Wake, Waker};
use tokio::runtime::{Builder, Handle, Runtime};
use tokio::sync::Notify;

/// The tokio of the blocking calls: one for the process, made when it is first used.
///
/// The thread that waits drives the I/O itself, so that a round trip does not cross threads. While nobody waits, a
/// background thread drives it for a moment every second: the tasks that close idle connections run there too.
fn runtime() -> Result<&'static Runtime, SqlFailure> {
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    if let Some(rt) = RUNTIME.get() {
        return Ok(rt);
    }
    let made = Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| SqlFailure::from_driver("blocking runtime", e))?;
    let mut first = false;
    let rt = RUNTIME.get_or_init(|| {
        first = true;
        made
    });
    #[cfg(feature = "livedb")]
    if first {
        use std::time::Duration;
        let idle = move || loop {
            std::thread::sleep(Duration::from_secs(1));
            rt.block_on(async { tokio::time::sleep(Duration::from_millis(1)).await });
        };
        std::thread::Builder::new()
            .name("litedbmodel".into())
            .spawn(idle)
            .map_err(|e| SqlFailure::from_driver("blocking runtime", e))?;
    }
    Ok(rt)
}

/// Whether this thread is running an async task, which must not be blocked.
///
/// `Handle::try_current` does not tell: it succeeds inside `spawn_blocking` too. A task has a budget of work, and the
/// code of `spawn_blocking` and `block_in_place` has none. Taking units until there is none left finds out; dropping
/// them, the last one first, gives them back.
fn in_async_task() -> bool {
    let mut cx = Context::from_waker(Waker::noop());
    let mut taken = Vec::with_capacity(256); // a task's budget is 128
    let limited = (0..256).any(|_| match tokio::task::coop::poll_proceed(&mut cx) {
        Poll::Ready(unit) => {
            taken.push(unit);
            false
        }
        Poll::Pending => true,
    });
    while taken.pop().is_some() {}
    limited
}

struct Woken(Notify);
impl Wake for Woken {
    fn wake(self: Arc<Self>) {
        self.0.notify_one();
    }
}

/// Waits for a future. Fails when it is called inside an async task, whose thread it would block: use `.await` there,
/// or `tokio::task::spawn_blocking`. (A task under `tokio::task::unconstrained` cannot be told apart; tokio panics.)
// @implements FR-504
pub fn wait<F: Future>(future: F) -> Result<F::Output, SqlFailure> {
    if Handle::try_current().is_ok() && in_async_task() {
        return Err(SqlFailure::new(
            "litedbmodel_runtime::blocking was called inside an async task: call the async function with .await, or move the call into tokio::task::spawn_blocking",
        ));
    }
    let rt = runtime()?;
    let _inside = rt.enter();
    let mut future = pin!(future);
    let woken = Arc::new(Woken(Notify::new()));
    let waker = Waker::from(woken.clone());
    // The future is polled outside `block_on`, so that it may call this function again: the body of a transaction does.
    loop {
        if let Poll::Ready(out) = future.as_mut().poll(&mut Context::from_waker(&waker)) {
            return Ok(out);
        }
        rt.block_on(woken.0.notified());
    }
}

/// Runs a generated function on `ctx`.
pub fn run<T, E: From<SqlFailure>>(
    ctx: &ExecutionContext,
    future: impl Future<Output = Result<T, E>>,
) -> Result<T, E> {
    let mut future = pin!(with_ambient_context(ctx, future));
    // SQLite waits for nothing but its own lock: the first poll is the whole run, and needs no tokio.
    if matches!(ctx.driver().native(), Some(Native::Sqlite(_))) && Handle::try_current().is_err() {
        if let Poll::Ready(out) = future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            return out;
        }
    }
    wait(future)?
}

/// [`crate::transaction`] with an ordinary function as its body, which calls [`run`] with the context it is given.
pub fn transaction<R, E: TxError>(
    ctx: &ExecutionContext,
    dialect: Dialect,
    options: &TransactionOptions,
    body: impl Fn(&ExecutionContext) -> Result<R, E>,
) -> Result<R, E> {
    wait(crate::exec_context::transaction(
        ctx,
        dialect,
        options,
        |tx| {
            let out = body(&tx);
            async { out }
        },
    ))?
}
