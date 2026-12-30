// The connection security settings of MySQL (the TS `DBConfig.mysql2`). Those of PostgreSQL are
// [PostgresOptions].

package litedbmodel_runtime

import (
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"

	gomysql "github.com/go-sql-driver/mysql"
)

// MysqlOptions are the MySQL-only settings of a [ConnectionConfig].
// @implements CONF-2, CONF-2-1
type MysqlOptions struct {
	// SSL connects over TLS; a server without TLS fails the connection. nil ⇒ no TLS.
	SSL *MysqlSSL
	// ServerPublicKey is the server's trusted RSA public key (PEM), which encrypts the password of a
	// connection without TLS. nil ⇒ the driver asks the server for its key, which it cannot verify.
	ServerPublicKey []byte
	// AllowPublicKeyRetrieval lets the driver ask the server for that key. go-sql-driver does so whenever it
	// needs the key and cannot be told not to: nil and true are that, and false fails the pool unless SSL or
	// ServerPublicKey keeps the driver from asking.
	AllowPublicKeyRetrieval *bool
}

// MysqlSSL is the TLS of a MySQL connection. CA, Cert and Key are PEM.
// @implements CONF-2, CONF-2-1
type MysqlSSL struct {
	// CA signs the server's certificate. nil ⇒ the system's roots.
	CA []byte
	// Cert and Key are the client's certificate and its private key.
	Cert []byte
	Key  []byte
	// RejectUnauthorized checks the server's certificate. nil ⇒ true. false checks nothing.
	RejectUnauthorized *bool
	// VerifyIdentity checks that the certificate names the configured host. nil ⇒ true.
	VerifyIdentity *bool
}

// applyMysqlOptions writes o onto the driver's config.
// @implements CONF-2, CONF-2-1
func applyMysqlOptions(cfg *gomysql.Config, o *MysqlOptions) error {
	if o == nil {
		return nil
	}
	if o.AllowPublicKeyRetrieval != nil && !*o.AllowPublicKeyRetrieval && o.SSL == nil && o.ServerPublicKey == nil {
		return errors.New("litedbmodel: go-sql-driver asks the server for its public key on a connection without TLS; " +
			"AllowPublicKeyRetrieval false needs SSL or ServerPublicKey")
	}
	if o.ServerPublicKey != nil {
		name, err := registerMysqlServerPublicKey(o.ServerPublicKey)
		if err != nil {
			return err
		}
		cfg.ServerPubKey = name
	}
	if o.SSL != nil {
		tlsConfig, err := o.SSL.tlsConfig()
		if err != nil {
			return err
		}
		cfg.TLS = tlsConfig
	}
	return nil
}

// registerMysqlServerPublicKey registers the key with the driver, which takes it by name only, under a name
// its content decides.
// @implements CONF-2, CONF-2-1
func registerMysqlServerPublicKey(publicKey []byte) (string, error) {
	block, _ := pem.Decode(publicKey)
	if block == nil {
		return "", errors.New("litedbmodel: ServerPublicKey is not PEM")
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return "", err
	}
	key, ok := parsed.(*rsa.PublicKey)
	if !ok {
		return "", errors.New("litedbmodel: ServerPublicKey is not an RSA key")
	}
	sum := sha256.Sum256(block.Bytes)
	name := "litedbmodel-" + hex.EncodeToString(sum[:])
	gomysql.RegisterServerPubKey(name, key)
	return name, nil
}

// tlsConfig is the crypto/tls config of s. The driver fills ServerName with the host it connects to.
// @implements CONF-2, CONF-2-1
func (s *MysqlSSL) tlsConfig() (*tls.Config, error) {
	config := &tls.Config{}
	if s.CA != nil {
		config.RootCAs = x509.NewCertPool()
		if !config.RootCAs.AppendCertsFromPEM(s.CA) {
			return nil, errors.New("litedbmodel: SSL.CA holds no PEM certificate")
		}
	}
	if s.Cert != nil || s.Key != nil {
		certificate, err := tls.X509KeyPair(s.Cert, s.Key)
		if err != nil {
			return nil, err
		}
		config.Certificates = []tls.Certificate{certificate}
	}
	switch {
	case s.RejectUnauthorized != nil && !*s.RejectUnauthorized:
		config.InsecureSkipVerify = true
	case s.VerifyIdentity != nil && !*s.VerifyIdentity:
		// crypto/tls checks the chain and the name together, so the chain alone is checked here.
		roots := config.RootCAs
		config.InsecureSkipVerify = true
		config.VerifyConnection = func(state tls.ConnectionState) error {
			intermediates := x509.NewCertPool()
			for _, c := range state.PeerCertificates[1:] {
				intermediates.AddCert(c)
			}
			_, err := state.PeerCertificates[0].Verify(x509.VerifyOptions{Roots: roots, Intermediates: intermediates})
			return err
		}
	}
	return config, nil
}
