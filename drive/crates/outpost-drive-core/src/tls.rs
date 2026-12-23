//! TLS client configuration trusting the OS root store (`rustls-platform-verifier`)
//! plus an optional per-Instance PEM CA certificate pin (`--ca-cert <pem>`).
//!
//! There is intentionally NO insecure "ignore TLS errors" option.

use std::fmt;
use std::path::Path;
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error as RustlsError, RootCertStore, SignatureScheme,
};
use rustls_platform_verifier::Verifier as PlatformVerifier;

use crate::error::{DriveError, Result};

/// Builds a `rustls::ClientConfig` backed by the OS certificate trust store
/// (`rustls-platform-verifier`) and an optional per-Instance PEM CA bundle
/// (`--ca-cert <pem>`).
///
/// Never disables certificate chain, hostname/SAN, or expiration checks.
pub fn build_tls_client_config(ca_cert_path: Option<&Path>) -> Result<ClientConfig> {
    let custom_certs = match ca_cert_path {
        Some(path) => Some(load_pem_certificates(path)?),
        None => None,
    };
    build_tls_client_config_with_certs(custom_certs.as_deref())
}

/// Builds a `rustls::ClientConfig` from raw PEM bytes (optional).
pub fn build_tls_client_config_from_pem(ca_cert_pem: Option<&[u8]>) -> Result<ClientConfig> {
    let custom_certs = match ca_cert_pem {
        Some(pem) => Some(parse_pem_certificates(pem, "<inline PEM>")?),
        None => None,
    };
    build_tls_client_config_with_certs(custom_certs.as_deref())
}

fn build_tls_client_config_with_certs(
    custom_certs: Option<&[CertificateDer<'static>]>,
) -> Result<ClientConfig> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());

    let platform_verifier = PlatformVerifier::new(Arc::clone(&provider)).map_err(|e| {
        DriveError::TlsConfig(format!("failed to initialize OS certificate verifier: {e}"))
    })?;

    let verifier: Arc<dyn ServerCertVerifier> = match custom_certs {
        None => Arc::new(platform_verifier),
        Some(certs) => {
            let mut roots = RootCertStore::empty();
            let (added, ignored) = roots.add_parsable_certificates(certs.iter().cloned());
            if added == 0 || ignored > 0 {
                return Err(DriveError::TlsConfig(format!(
                    "custom CA certificate bundle rejected: {added} valid, {ignored} unparsable X.509 certificates"
                )));
            }
            let pinned_verifier =
                WebPkiServerVerifier::builder_with_provider(Arc::new(roots), Arc::clone(&provider))
                    .build()
                    .map_err(|e| {
                        DriveError::TlsConfig(format!("failed to build custom CA verifier: {e}"))
                    })?;

            Arc::new(CompositeCertVerifier {
                platform: platform_verifier,
                pinned: pinned_verifier,
                provider: Arc::clone(&provider),
            })
        }
    };

    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| DriveError::TlsConfig(format!("failed to configure TLS versions: {e}")))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();

    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(config)
}

/// Loads one or more PEM-encoded X.509 certificates from `path`.
pub fn load_pem_certificates(path: &Path) -> Result<Vec<CertificateDer<'static>>> {
    let bytes = std::fs::read(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    parse_pem_certificates(&bytes, &path.display().to_string())
}

fn parse_pem_certificates(
    pem_bytes: &[u8],
    source_label: &str,
) -> Result<Vec<CertificateDer<'static>>> {
    let mut certs = Vec::new();
    for item in CertificateDer::pem_slice_iter(pem_bytes) {
        let cert = item.map_err(|e| {
            DriveError::TlsConfig(format!("invalid PEM certificate in {source_label}: {e}"))
        })?;
        certs.push(cert);
    }
    if certs.is_empty() {
        return Err(DriveError::TlsConfig(format!(
            "no PEM certificates found in {source_label}"
        )));
    }
    Ok(certs)
}

/// Verifies server certificates against the configured per-Instance custom CA
/// first (with full WebPKI chain, expiration, and SAN/hostname checks) and falls
/// back to the OS root store (`rustls-platform-verifier`) when not chained to
/// the custom CA. Never skips verification.
struct CompositeCertVerifier {
    platform: PlatformVerifier,
    pinned: Arc<WebPkiServerVerifier>,
    provider: Arc<CryptoProvider>,
}

impl fmt::Debug for CompositeCertVerifier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CompositeCertVerifier")
            .finish_non_exhaustive()
    }
}

impl ServerCertVerifier for CompositeCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, RustlsError> {
        match self.pinned.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        ) {
            Ok(verified) => Ok(verified),
            Err(pinned_err) => self
                .platform
                .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
                .map_err(|platform_err| {
                    // When the certificate was not issued by the pinned custom CA, preserve
                    // the OS verifier's more specific error (e.g. expired public cert or SAN mismatch).
                    if matches!(
                        pinned_err,
                        RustlsError::InvalidCertificate(rustls::CertificateError::UnknownIssuer)
                    ) {
                        platform_err
                    } else {
                        pinned_err
                    }
                }),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    struct TestPki {
        ca_pem: String,
        server_cert_der: CertificateDer<'static>,
        server_key_der: rustls::pki_types::PrivateKeyDer<'static>,
    }

    fn generate_test_pki(san: &str) -> TestPki {
        let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca_params
            .distinguished_name
            .push(DnType::CommonName, "Outpost Drive Test CA");
        let ca_key = KeyPair::generate().unwrap();
        let ca_cert = ca_params.self_signed(&ca_key).unwrap();

        let leaf_params = CertificateParams::new(vec![san.to_string()]).unwrap();
        let leaf_key = KeyPair::generate().unwrap();
        let leaf_cert = leaf_params.signed_by(&leaf_key, &ca_cert, &ca_key).unwrap();

        TestPki {
            ca_pem: ca_cert.pem(),
            server_cert_der: leaf_cert.der().clone(),
            server_key_der: rustls::pki_types::PrivateKeyDer::Pkcs8(
                leaf_key.serialize_der().into(),
            ),
        }
    }

    async fn spawn_https_ok_server(
        pki: &TestPki,
    ) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
        let server_config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![pki.server_cert_der.clone()],
            pki.server_key_der.clone_key(),
        )
        .unwrap();

        let acceptor = TlsAcceptor::from(Arc::new(server_config));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                if let Ok(mut tls_stream) = acceptor.accept(stream).await {
                    let mut buf = [0u8; 1024];
                    let _ = tls_stream.read(&mut buf).await;
                    let _ = tls_stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await;
                    let _ = tls_stream.shutdown().await;
                }
            }
        });
        (addr, handle)
    }

    #[tokio::test]
    async fn custom_ca_is_rejected_without_pin_and_accepted_with_matching_pin() {
        let pki = generate_test_pki("127.0.0.1");
        let wrong_ca = generate_test_pki("127.0.0.1");

        // 1. Without --ca-cert, OS root store rejects our private test CA.
        let (addr1, h1) = spawn_https_ok_server(&pki).await;
        let client_default = reqwest::Client::builder()
            .use_preconfigured_tls(build_tls_client_config(None).unwrap())
            .build()
            .unwrap();
        let err = client_default
            .get(format!("https://{addr1}/healthz"))
            .send()
            .await
            .expect_err("untrusted custom CA must be rejected");
        assert!(
            err.is_connect() || err.is_request(),
            "unexpected error: {err}"
        );
        let _ = h1.await;

        // 2. With a DIFFERENT --ca-cert, handshake still fails.
        let (addr2, h2) = spawn_https_ok_server(&pki).await;
        let client_wrong = reqwest::Client::builder()
            .use_preconfigured_tls(
                build_tls_client_config_from_pem(Some(wrong_ca.ca_pem.as_bytes())).unwrap(),
            )
            .build()
            .unwrap();
        client_wrong
            .get(format!("https://{addr2}/healthz"))
            .send()
            .await
            .expect_err("wrong CA pin must be rejected");
        let _ = h2.await;

        // 3. With the matching --ca-cert PEM file, HTTPS succeeds.
        let dir = tempfile::tempdir().unwrap();
        let ca_path = dir.path().join("ca.pem");
        std::fs::write(&ca_path, &pki.ca_pem).unwrap();

        let (addr3, h3) = spawn_https_ok_server(&pki).await;
        let client_pinned = reqwest::Client::builder()
            .use_preconfigured_tls(build_tls_client_config(Some(&ca_path)).unwrap())
            .build()
            .unwrap();
        let resp = client_pinned
            .get(format!("https://{addr3}/healthz"))
            .send()
            .await
            .expect("matching CA pin should succeed");
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        assert_eq!(resp.text().await.unwrap(), "ok");
        let _ = h3.await;
    }

    #[tokio::test]
    async fn custom_ca_still_enforces_hostname_san_verification() {
        // Server cert only has SAN for "other.example.test", NOT 127.0.0.1.
        let pki = generate_test_pki("other.example.test");
        let (addr, h) = spawn_https_ok_server(&pki).await;
        let client = reqwest::Client::builder()
            .use_preconfigured_tls(
                build_tls_client_config_from_pem(Some(pki.ca_pem.as_bytes())).unwrap(),
            )
            .build()
            .unwrap();
        client
            .get(format!("https://{addr}/healthz"))
            .send()
            .await
            .expect_err("SAN mismatch must still fail even with matching CA");
        let _ = h.await;
    }

    #[test]
    fn empty_or_invalid_pem_ca_file_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let empty_path = dir.path().join("empty.pem");
        std::fs::write(&empty_path, b"not a pem cert").unwrap();
        assert!(matches!(
            build_tls_client_config(Some(&empty_path)),
            Err(DriveError::TlsConfig(_))
        ));

        let missing_path = dir.path().join("missing.pem");
        assert!(matches!(
            build_tls_client_config(Some(&missing_path)),
            Err(DriveError::Io { .. })
        ));
    }
}
