//! axum handlers that read and write: their futures are what axum asks for (`Send`), on a tokio of several threads and
//! of one, and the reads of a request go to the writer after ITS commit, not after another request's.

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use litedbmodel_runtime::{
    for_routing, sql_failure_of, transaction, with_ambient_context, BehaviorError,
    ConnectionRegistry, ConstraintKind, ReaderWriterPools, RoutingConfig, SqlFailure, SqliteDriver,
    StickyOptions, TransactionOptions, TxDialect, WriterStickyClock,
};
use std::error::Error;
use std::sync::Arc;
use tower::ServiceExt;

#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/create.rs"]
mod create;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/lookup.rs"]
mod lookup;

/// The error of the application.
#[derive(Debug)]
enum AppError {
    EmailTaken,
    Refused,
    Database(Box<dyn Error + Send + Sync>),
}
impl From<SqlFailure> for AppError {
    fn from(e: SqlFailure) -> Self {
        AppError::Database(e.into())
    }
}
impl From<BehaviorError> for AppError {
    fn from(e: BehaviorError) -> Self {
        match sql_failure_of(&e) {
            Some(f) if f.constraint == Some(ConstraintKind::Unique) => AppError::EmailTaken,
            _ => AppError::Database(e.into()),
        }
    }
}
impl AsRef<dyn Error + Send + Sync> for AppError {
    fn as_ref(&self) -> &(dyn Error + Send + Sync + 'static) {
        self
    }
}
impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl Error for AppError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            AppError::Database(e) => Some(&**e),
            _ => None,
        }
    }
}
impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = match self {
            AppError::EmailTaken => StatusCode::CONFLICT,
            AppError::Refused => StatusCode::UNPROCESSABLE_ENTITY,
            AppError::Database(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        status.into_response()
    }
}

/// Writes, then says which database the same request reads from.
async fn sign_up(
    State(routing): State<Arc<RoutingConfig>>,
    Path((email, refuse)): Path<(String, bool)>,
) -> Result<String, AppError> {
    let ctx = for_routing(routing)?;
    transaction(
        &ctx,
        TxDialect::Sqlite,
        &TransactionOptions::default(),
        |_| async {
            create::create(email.clone(), None).await?;
            if refuse {
                return Err(AppError::Refused);
            }
            Ok(())
        },
    )
    .await?;
    read_from(&ctx).await
}
async fn read(State(routing): State<Arc<RoutingConfig>>) -> Result<String, AppError> {
    read_from(&for_routing(routing)?).await
}
async fn read_from(ctx: &litedbmodel_runtime::ExecutionContext) -> Result<String, AppError> {
    Ok(
        with_ambient_context(ctx, lookup::findUnique("which".into()))
            .await?
            .and_then(|row| row.name)
            .unwrap_or_default(),
    )
}

async fn requests() {
    let database = |name: &str| {
        Arc::new(
            SqliteDriver::in_memory(&[
                "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT)".into(),
                format!("INSERT INTO users (email, name) VALUES ('which', '{name}')"),
            ])
            .unwrap(),
        )
    };
    let pools = ReaderWriterPools::split(database("reader"), database("writer"));
    let registry = ConnectionRegistry::from_default(pools).build().unwrap();
    let routing = Arc::new(RoutingConfig {
        registry,
        sticky: WriterStickyClock::new(StickyOptions::default()),
    });
    let app = Router::new()
        .route("/sign_up/{email}/{refuse}", get(sign_up))
        .route("/read", get(read))
        .with_state(routing);
    let request = |path: &'static str| {
        let app = app.clone();
        // A task of its own, as the server starts one.
        async move {
            tokio::spawn(async move {
                let response = app
                    .oneshot(Request::get(path).body(Body::empty()).unwrap())
                    .await
                    .unwrap();
                let status = response.status().as_u16();
                (
                    status,
                    String::from_utf8(
                        axum::body::to_bytes(response.into_body(), 1000)
                            .await
                            .unwrap()
                            .to_vec(),
                    )
                    .unwrap(),
                )
            })
            .await
            .unwrap()
        }
    };
    assert_eq!(request("/read").await, (200, "reader".into()));
    let (wrote, other) = tokio::join!(request("/sign_up/a@x/false"), request("/read"));
    assert_eq!(
        (wrote, other),
        ((200, "writer".into()), (200, "reader".into()))
    );
    assert_eq!(
        request("/read").await,
        (200, "reader".into()),
        "a later request has not written"
    );
    assert_eq!(
        request("/sign_up/a@x/false").await.0,
        409,
        "the address is taken"
    );
    assert_eq!(request("/sign_up/b@x/true").await.0, 422);
    assert_eq!(
        request("/sign_up/b@x/false").await.0,
        200,
        "the refused request left nothing behind"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn requests_on_several_threads() {
    requests().await;
}
#[tokio::test]
async fn requests_on_one_thread() {
    requests().await;
}
