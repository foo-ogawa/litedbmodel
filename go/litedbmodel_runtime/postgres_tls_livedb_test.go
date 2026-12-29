package litedbmodel_runtime

// TLS to PostgreSQL, on the TLS-only server of docker-compose.tls.yml.

import (
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// tlsFile is a file test/fixtures/tls/gen-certs.sh made.
func tlsFile(name string) string {
	return filepath.Join(envOr("TEST_TLS_DIR", "/tmp/litedbmodel-tls"), name)
}

func tlsPort(t *testing.T, name, fallback string) int {
	t.Helper()
	port, err := strconv.Atoi(envOr(name, fallback))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return port
}

// expectConnect builds the pool [DBModel.SetConfig] would for config, which connects once. An empty failure
// expects the connection; else the error has to hold it.
func expectConnect(t *testing.T, label string, config ConnectionConfig, failure string) {
	t.Helper()
	factory, err := poolFactoryFor(config.Driver)
	if err != nil {
		t.Fatal(err)
	}
	built, err := factory(resolveConnectionConfig(config), "reader")
	if err == nil {
		_ = built.Close()
	}
	switch {
	case failure == "" && err != nil:
		t.Errorf("%s: %v", label, err)
	case failure != "" && err == nil:
		t.Errorf("%s: connected, want a failure with %q", label, failure)
	case failure != "" && !strings.Contains(err.Error(), failure):
		t.Errorf("%s: %v, want a failure with %q", label, err, failure)
	}
}

// @verifies CONF-5, CONF-5-1
func TestPostgresTLSFollowsPGSSLMODELive(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	port := tlsPort(t, "TEST_TLS_PG_PORT", "5434")
	for _, c := range []struct{ label, mode, root, host, failure string }{
		{"prefer encrypts", "prefer", "", "127.0.0.1", ""},
		{"require without a CA encrypts without checking", "require", "", "127.0.0.2", ""},
		{"require, another CA", "require", "other-ca.pem", "127.0.0.1", "certificate"},
		{"verify-ca does not check the name", "verify-ca", "ca.pem", "127.0.0.2", ""},
		{"verify-full, the server's CA", "verify-full", "ca.pem", "127.0.0.1", ""},
		{"verify-full, another CA", "verify-full", "other-ca.pem", "127.0.0.1", "certificate"},
		{"verify-full, a name the certificate does not hold", "verify-full", "ca.pem", "127.0.0.2", "certificate"},
		{"disable, against a server that requires TLS", "disable", "ca.pem", "127.0.0.1", "pg_hba.conf"},
		{"unset: no TLS", "", "ca.pem", "127.0.0.1", "pg_hba.conf"},
	} {
		t.Setenv("PGSSLMODE", c.mode)
		root := ""
		if c.root != "" {
			root = tlsFile(c.root)
		}
		t.Setenv("PGSSLROOTCERT", root)
		expectConnect(t, c.label, ConnectionConfig{Driver: "postgres", Host: c.host, Port: port,
			User: "testuser", Password: "testpass", Database: "postgres"}, c.failure)
	}
}
