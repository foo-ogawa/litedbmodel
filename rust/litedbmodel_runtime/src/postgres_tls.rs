//! TLS of the PostgreSQL connections `tokio-postgres` opens, on rustls: the connector it asks for, and the rustls
//! config [`PostgresSsl`] says. One config is built for a pool; nothing here runs for a statement.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::verify_server_cert_signed_by_trust_anchor;
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms};
use rustls::server::ParsedCertificate;
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use rustls_pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_postgres::tls::{ChannelBinding, MakeTlsConnect, TlsConnect, TlsStream};
use tokio_rustls::TlsConnector;

use crate::connection_routing::PostgresSsl;

/// The checks a setting turns off: the name of the server's certificate is not checked, and without `roots`
/// nothing of the certificate is.
// @implements CONF-5
#[derive(Debug)]
struct Unnamed {
    roots: Option<RootCertStore>,
    algorithms: WebPkiSupportedAlgorithms,
}

// @implements CONF-5
impl ServerCertVerifier for Unnamed {
    // @implements CONF-5
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if let Some(roots) = &self.roots {
            verify_server_cert_signed_by_trust_anchor(
                &ParsedCertificate::try_from(end_entity)?,
                roots,
                intermediates,
                now,
                self.algorithms.all,
            )?;
        }
        Ok(ServerCertVerified::assertion())
    }

    // @implements CONF-5
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    // @implements CONF-5
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    // @implements CONF-5
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// The rustls config of `ssl`; `None` when its PEM material cannot be loaded.
// @implements CONF-5
fn client_config(ssl: &PostgresSsl) -> Option<ClientConfig> {
    // ring, as the rest of the TLS stack here is built (sqlx): rustls deprecates it for lacking post-quantum algorithms.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let algorithms = provider.signature_verification_algorithms;
    let builder = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .ok()?;
    let checked = ssl.reject_unauthorized != Some(false);
    let roots = if !checked {
        None
    } else {
        let mut roots = RootCertStore::empty();
        match &ssl.ca {
            Some(ca) => {
                for certificate in CertificateDer::pem_slice_iter(ca) {
                    roots.add(certificate.ok()?).ok()?;
                }
            }
            // The certificate authorities of the system (`SSL_CERT_FILE` and `SSL_CERT_DIR` come first).
            None => {
                roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
            }
        }
        Some(roots)
    };
    let verified = match roots {
        Some(roots) if ssl.verify_identity != Some(false) => builder.with_root_certificates(roots),
        roots => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Unnamed { roots, algorithms })),
    };
    if ssl.cert.is_none() && ssl.key.is_none() {
        return Some(verified.with_no_client_auth());
    }
    let chain = CertificateDer::pem_slice_iter(ssl.cert.as_deref().unwrap_or_default())
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    let key = PrivateKeyDer::from_pem_slice(ssl.key.as_deref().unwrap_or_default()).ok()?;
    verified.with_client_auth_cert(chain, key).ok()
}

/// What `deadpool-postgres` makes the TLS of each connection with.
// @implements CONF-5
#[derive(Clone)]
pub(crate) struct PgTls(TlsConnector);

// @implements CONF-5
impl PgTls {
    /// The connector of `ssl`; `None` when its PEM material cannot be loaded.
    // @implements CONF-5
    pub(crate) fn new(ssl: &PostgresSsl) -> Option<Self> {
        client_config(ssl).map(|config| PgTls(TlsConnector::from(Arc::new(config))))
    }
}

/// [`PgTls`] for one host, which the certificate is checked against.
// @implements CONF-5
pub(crate) struct PgTlsConnect {
    connector: TlsConnector,
    host: ServerName<'static>,
}

/// A connection over TLS.
// @implements CONF-5
pub(crate) struct PgTlsStream<S>(tokio_rustls::client::TlsStream<S>);

// @implements CONF-5
impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> MakeTlsConnect<S> for PgTls {
    type Stream = PgTlsStream<S>;
    type TlsConnect = PgTlsConnect;
    type Error = rustls_pki_types::InvalidDnsNameError;

    // @implements CONF-5
    fn make_tls_connect(&mut self, host: &str) -> Result<PgTlsConnect, Self::Error> {
        Ok(PgTlsConnect {
            connector: self.0.clone(),
            host: ServerName::try_from(host.to_string())?,
        })
    }
}

// @implements CONF-5
impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> TlsConnect<S> for PgTlsConnect {
    type Stream = PgTlsStream<S>;
    type Error = io::Error;
    type Future = Pin<Box<dyn Future<Output = io::Result<PgTlsStream<S>>> + Send>>;

    // @implements CONF-5
    fn connect(self, stream: S) -> Self::Future {
        Box::pin(async move {
            self.connector
                .connect(self.host, stream)
                .await
                .map(PgTlsStream)
        })
    }
}

// @implements CONF-5
impl<S: AsyncRead + AsyncWrite + Unpin> TlsStream for PgTlsStream<S> {
    /// None is offered: SCRAM authenticates without the binding to the TLS channel.
    // @implements CONF-5
    fn channel_binding(&self) -> ChannelBinding {
        ChannelBinding::none()
    }
}

// @implements CONF-5
impl<S: AsyncRead + AsyncWrite + Unpin> AsyncRead for PgTlsStream<S> {
    // @implements CONF-5
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

// @implements CONF-5
impl<S: AsyncRead + AsyncWrite + Unpin> AsyncWrite for PgTlsStream<S> {
    // @implements CONF-5
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }

    // @implements CONF-5
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    // @implements CONF-5
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}
