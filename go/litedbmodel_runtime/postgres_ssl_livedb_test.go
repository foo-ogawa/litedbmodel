package litedbmodel_runtime

// DBConfig.Postgres.SSL on the TLS-only PostgreSQL server of docker-compose.tls.yml. The server's certificate holds
// localhost and 127.0.0.1, not 127.0.0.2.

import (
	"context"
	"os"
	"testing"
)

func pgSSLConfig(t *testing.T, host string, ssl *PostgresSSL) ConnectionConfig {
	t.Helper()
	config := ConnectionConfig{Driver: "postgres", Host: host, Port: tlsPort(t, "TEST_TLS_PG_PORT", "5434"),
		User: "testuser", Password: "testpass", Database: "postgres"}
	if ssl != nil {
		config.Postgres = &PostgresOptions{SSL: ssl}
	}
	return config
}

// @verifies CONF-5-01
func TestGoPostgresSSLConnectsOverTLSOnlyLive_postgres(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	t.Setenv("PGSSLMODE", "")
	ca := tlsPEM(t, "ca.pem")
	expectConnect(t, "the server's CA, a host name", pgSSLConfig(t, "localhost", &PostgresSSL{CA: ca}), "")
	expectConnect(t, "the server's CA, an IP address", pgSSLConfig(t, "127.0.0.1", &PostgresSSL{CA: ca}), "")
	// The database of the other tests, which has no TLS.
	plain := pgSSLConfig(t, "127.0.0.1", &PostgresSSL{CA: ca})
	plain.Port, plain.Database = tlsPort(t, "TEST_DB_PORT", "5433"), "testdb"
	expectConnect(t, "a server without TLS", plain, "server refused TLS connection")

	// The client certificate and key reach the server.
	resetDBModel(t)
	if err := DBModel.SetConfig(DBConfig{Host: "127.0.0.1", Port: tlsPort(t, "TEST_TLS_PG_PORT", "5434"),
		Database: "postgres", User: "testuser", Password: "testpass",
		Postgres: &PostgresOptions{SSL: &PostgresSSL{CA: ca, Cert: tlsPEM(t, "client.pem"), Key: tlsPEM(t, "client.key")}}},
		DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	var client string
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		out, err := execPayload(ctx, namedStatement("", "SELECT client_dn FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl", false))
		if err == nil {
			client = out.Items[0].Get("client_dn").AsString()
		}
		return err
	})
	if err != nil || client != "/CN=testclient" {
		t.Fatalf("the client certificate: %q, error %v", client, err)
	}
}

// @verifies CONF-5-02
func TestGoPostgresSSLChecksTheCertificateAndTheNameLive_postgres(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	ca, otherCA := tlsPEM(t, "ca.pem"), tlsPEM(t, "other-ca.pem")
	expectConnect(t, "another CA", pgSSLConfig(t, "127.0.0.1", &PostgresSSL{CA: otherCA}), "certificate")
	expectConnect(t, "the system's roots", pgSSLConfig(t, "127.0.0.1", &PostgresSSL{}), "certificate")
	expectConnect(t, "a name the certificate does not hold", pgSSLConfig(t, "127.0.0.2", &PostgresSSL{CA: ca}), "certificate")
}

func TestGoPostgresSSLOnlyFalseTurnsACheckOffLive_postgres(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	ca, otherCA, no := tlsPEM(t, "ca.pem"), tlsPEM(t, "other-ca.pem"), false
	expectConnect(t, "nothing checked", pgSSLConfig(t, "127.0.0.2", &PostgresSSL{CA: otherCA, RejectUnauthorized: &no}), "")
	expectConnect(t, "the name not checked", pgSSLConfig(t, "127.0.0.2", &PostgresSSL{CA: ca, VerifyIdentity: &no}), "")
	expectConnect(t, "another CA, the name not checked", pgSSLConfig(t, "127.0.0.1", &PostgresSSL{CA: otherCA, VerifyIdentity: &no}), "certificate")
}

// @verifies CONF-5-03
func TestGoPostgresSSLComesBeforePGSSLMODELive_postgres(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	ca := tlsPEM(t, "ca.pem")
	t.Setenv("PGSSLMODE", "disable")
	// A file that is not there fails the connection when pgx reads the variable.
	t.Setenv("PGSSLROOTCERT", tlsFile("absent.pem"))
	expectConnect(t, "the setting", pgSSLConfig(t, "127.0.0.1", &PostgresSSL{CA: ca}), "")
	t.Setenv("PGSSLROOTCERT", "")
	expectConnect(t, "the variable, without a setting", pgSSLConfig(t, "127.0.0.1", nil), "pg_hba.conf")
	t.Setenv("PGSSLMODE", "require")
	expectConnect(t, "the variable, require", pgSSLConfig(t, "127.0.0.2", nil), "")
	expectConnect(t, "the setting over require", pgSSLConfig(t, "127.0.0.2", &PostgresSSL{CA: ca}), "certificate")
}

func TestGoPostgresSSLWriterConfigTakesItLive_postgres(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	t.Setenv("PGSSLMODE", "disable")
	resetDBModel(t)
	config := DBConfig{Host: "localhost", Port: tlsPort(t, "TEST_TLS_PG_PORT", "5434"),
		Database: "postgres", User: "testuser", Password: "testpass",
		Postgres: &PostgresOptions{SSL: &PostgresSSL{CA: tlsPEM(t, "ca.pem")}}}
	if err := DBModel.SetConfig(config, DBConfigOptions{WriterConfig: &DBConfig{Host: "127.0.0.1"}}); err != nil {
		t.Fatal(err)
	}
	var overTLS int
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		return DBModel.WithWriter(ctx, func(ctx context.Context) error {
			out, err := execPayload(ctx, namedStatement("", "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl", false))
			if err == nil {
				overTLS = len(out.Items)
			}
			return err
		})
	})
	if err != nil || overTLS != 1 {
		t.Fatalf("the writer's connection over TLS: %d, error %v", overTLS, err)
	}
	other := &DBConfig{Host: "127.0.0.1", Postgres: &PostgresOptions{SSL: &PostgresSSL{CA: tlsPEM(t, "other-ca.pem")}}}
	if err := DBModel.SetConfig(config, DBConfigOptions{WriterConfig: other}); err == nil {
		t.Fatal("a writer whose own setting does not match connected")
	}
}

func tlsPEM(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(tlsFile(name))
	if err != nil {
		t.Fatalf("read TLS fixture %s: %v", name, err)
	}
	return data
}
