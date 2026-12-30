// The TLS settings of a PostgreSQL connection (the TS `DBConfig.postgres`). Without them pgx reads PGSSLMODE and
// the other libpq environment variables.

package litedbmodel_runtime

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
)

// PostgresOptions are the PostgreSQL-only settings of a [ConnectionConfig].
// @implements CONF-5
type PostgresOptions struct {
	// SSL connects over TLS only, whatever PGSSLMODE says; a server without TLS fails the connection. nil ⇒
	// PGSSLMODE and the other libpq environment variables decide.
	SSL *PostgresSSL
}

// PostgresSSL is the TLS of a PostgreSQL connection. CA, Cert and Key are PEM;
// a nil CA is the system's roots. The certificate and the host name it names are checked unless the field says
// false.
// @implements CONF-5
type PostgresSSL struct {
	CA                 []byte
	Cert               []byte
	Key                []byte
	RejectUnauthorized *bool
	VerifyIdentity     *bool
}

// tlsConfig builds a fresh client configuration for a PostgreSQL connection.
// @implements CONF-5
func (s *PostgresSSL) tlsConfig() (*tls.Config, error) {
	cfg := new(tls.Config)
	if s.CA != nil {
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(s.CA) {
			return nil, errors.New("litedbmodel: SSL.CA holds no PEM certificate")
		}
		cfg.RootCAs = roots
	}
	if s.Key != nil || s.Cert != nil {
		pair, err := tls.X509KeyPair(s.Cert, s.Key)
		if err != nil {
			return nil, err
		}
		cfg.Certificates = []tls.Certificate{pair}
	}
	if s.RejectUnauthorized != nil && !*s.RejectUnauthorized {
		cfg.InsecureSkipVerify = true
	} else if s.VerifyIdentity != nil && !*s.VerifyIdentity {
		// Verify the chain without a DNS name when only host verification is disabled.
		roots := cfg.RootCAs
		cfg.InsecureSkipVerify = true
		cfg.VerifyConnection = func(state tls.ConnectionState) error {
			chain := state.PeerCertificates
			if len(chain) == 0 {
				return errors.New("litedbmodel: missing server certificate")
			}
			opts := x509.VerifyOptions{Roots: roots, Intermediates: x509.NewCertPool()}
			for _, issuer := range chain[1:] {
				opts.Intermediates.AddCert(issuer)
			}
			_, err := chain[0].Verify(opts)
			return err
		}
	}
	return cfg, nil
}
