//! The runtime's usage examples, kept here as tests so they are compiled and run. No database is needed.

use litedbmodel_runtime::{Row, SqlFailure, Value};

/// A [`Row`] built by hand, and its columns read by type.
// @verifies API-1
#[test]
fn a_row_reads_its_columns_by_type() -> Result<(), SqlFailure> {
    let row = Row::new([("id", Value::Int(1)), ("name", Value::Null)]);
    let id: i64 = row.get("id")?;
    let name: Option<String> = row.get("name")?;
    assert_eq!((id, name), (1, None));
    Ok(())
}

/// The web server's request scope (`litedbmodel_runtime::web`): the layer at startup, `blocking` in a handler.
/// That a request's SQL shares one connection is tested on a live database in `web_request_scope.rs`.
#[cfg(feature = "web")]
mod web_server {
    use axum::extract::Path;
    use axum::routing::get;
    use axum::Router;
    use litedbmodel_runtime::web::{blocking, LiteDBModelLayer};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    /// Stands in for the application's synchronous code, where the generated functions are called.
    // @implements REQ-1
    fn find_user(id: i64) -> String {
        format!("user {id}")
    }

    // @implements REQ-1
    fn app() -> Router {
        Router::new()
            .route("/users/{id}", get(show))
            .layer(LiteDBModelLayer::new()) // a scope for each request
    }

    // @implements REQ-1
    async fn show(Path(id): Path<i64>) -> String {
        blocking(move || find_user(id)).await.unwrap()
    }

    // @verifies REQ-1
    #[tokio::test]
    async fn a_handler_returns_what_its_blocking_call_returns() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app()).await.unwrap() });

        let mut client = TcpStream::connect(addr).await.unwrap();
        client
            .write_all(b"GET /users/7 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).await.unwrap();

        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.ends_with("\r\n\r\nuser 7"), "{response}");
    }
}
