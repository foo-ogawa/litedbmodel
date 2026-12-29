//! A web server's request scope: one request keeps one connection per pool, whichever threads serve it.
//!
//! The drivers are synchronous (they `block_on` a runtime of their own), so a handler runs its SQL on a
//! blocking thread, and an async task moves between threads at every `.await`. The request's scope
//! therefore lives in the request's task ([`LiteDBModelLayer`] puts it in a tokio task-local), and
//! [`blocking`] carries it to the blocking thread for the duration of the call.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use crate::connection_routing::{RequestScope, ScopeTable, DEFAULT_CONNECT_TIMEOUT_MILLIS};

// @implements REQ-1, REQ-2
tokio::task_local! {
    static REQUEST: Arc<RequestScope>;
}

/// The tower layer that gives every request its own scope. Add it once when building the server, and run
/// the request's SQL inside [`blocking`]. The scope ends when the response is done or the client goes away:
/// the connections go back to the pool after the SQL still running has finished. SQL that runs after the end
/// is not an error; it takes connections of its own, from the writer pool of a database the request wrote to.
// @implements REQ-1, REQ-2
#[derive(Clone, Debug)]
pub struct LiteDBModelLayer {
    wait: Duration,
}

// @implements REQ-1, REQ-2
impl LiteDBModelLayer {
    /// A layer whose requests wait up to the pool's default bound on getting a connection
    /// ([`crate::connection_routing::ConnectionConfig::connect_timeout_millis`]) for each other's SQL.
    // @implements REQ-1, REQ-2
    pub fn new() -> Self {
        LiteDBModelLayer {
            wait: Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MILLIS),
        }
    }

    /// Wait up to `wait` instead (use the `connect_timeout_millis` the pools were built with).
    // @implements REQ-1, REQ-2
    pub fn wait(mut self, wait: Duration) -> Self {
        self.wait = wait;
        self
    }
}

// @implements REQ-1, REQ-2
impl Default for LiteDBModelLayer {
    // @implements REQ-1, REQ-2
    fn default() -> Self {
        Self::new()
    }
}

// @implements REQ-1, REQ-2
impl<S> tower_layer::Layer<S> for LiteDBModelLayer {
    type Service = LiteDBModelService<S>;

    // @implements REQ-1, REQ-2
    fn layer(&self, inner: S) -> Self::Service {
        LiteDBModelService {
            inner,
            wait: self.wait,
        }
    }
}

/// The service [`LiteDBModelLayer`] builds.
// @implements REQ-1, REQ-2
#[derive(Clone, Debug)]
pub struct LiteDBModelService<S> {
    inner: S,
    wait: Duration,
}

/// Ends the request's scope when the request's future ends or is dropped (a client that went away).
// @implements REQ-1, REQ-2
struct RequestEnd(Arc<RequestScope>);

// @implements REQ-1, REQ-2
impl Drop for RequestEnd {
    // @implements REQ-1, REQ-2
    fn drop(&mut self) {
        if let Some(table) = self.0.end() {
            release_off_the_async_thread(table);
        }
    }
}

/// The drivers release a connection on their own runtime, which an async worker may not block on.
// @implements REQ-2
fn release_off_the_async_thread(table: ScopeTable) {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn_blocking(move || table.release_all());
        }
        Err(_) => table.release_all(),
    }
}

// @implements REQ-1, REQ-2
impl<S, Req> tower_service::Service<Req> for LiteDBModelService<S>
where
    S: tower_service::Service<Req>,
    S::Future: Send + 'static,
    S::Response: Send + 'static,
    S::Error: Send + 'static,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<S::Response, S::Error>> + Send>>;

    // @implements REQ-1, REQ-2
    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    // @implements REQ-1, REQ-2
    fn call(&mut self, req: Req) -> Self::Future {
        let scope = Arc::new(RequestScope::new(self.wait));
        let end = RequestEnd(Arc::clone(&scope));
        let inner = self.inner.call(req);
        Box::pin(REQUEST.scope(scope, async move {
            let _end = end;
            inner.await
        }))
    }
}

/// Why [`blocking`] did not return the closure's value.
// @implements REQ-2
#[derive(Debug)]
pub enum Error {
    /// The blocking task panicked or was cancelled.
    Join(tokio::task::JoinError),
    /// Another call of the same request still held the request's connections after the wait.
    Busy,
}

// @implements REQ-2
impl std::fmt::Display for Error {
    // @implements REQ-2
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Join(e) => write!(f, "litedbmodel: blocking call failed: {e}"),
            Error::Busy => write!(
                f,
                "litedbmodel: the request's connections stayed in use by another call"
            ),
        }
    }
}

// @implements REQ-2
impl std::error::Error for Error {}

/// Run `f` (synchronous litedbmodel calls) on a blocking thread as part of the current request: its SQL
/// uses the request's connection of each pool, in order with the request's other calls (a call that
/// finds them in use waits for it). Outside a request (no [`LiteDBModelLayer`]) it runs plain, and
/// its SQL needs a scope of its own (`Middleware::run`).
// @implements REQ-1, REQ-2
pub async fn blocking<R, F>(f: F) -> Result<R, Error>
where
    R: Send + 'static,
    F: FnOnce() -> R + Send + 'static,
{
    match REQUEST.try_with(Arc::clone) {
        Ok(scope) => tokio::task::spawn_blocking(move || scope.run(f))
            .await
            .map_err(Error::Join)?
            .map_err(|_| Error::Busy),
        Err(_) => tokio::task::spawn_blocking(f).await.map_err(Error::Join),
    }
}
