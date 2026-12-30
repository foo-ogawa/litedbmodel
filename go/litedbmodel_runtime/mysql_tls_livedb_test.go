package litedbmodel_runtime

// TLS and public key settings of MySQL, on the TLS server of docker-compose.tls.yml.

import (
	"context"
	"fmt"
	"maps"
	"os"
	"reflect"
	"strings"
	"testing"
)

// A writer takes what WriterConfig leaves out from the reader's config: the host, the port, the user, the password and
// the TLS settings.
// @verifies CONF-8
func TestMysqlWriterConfigTakesWhatItLeavesOutLive(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	resetDBModel(t)
	config := DBConfig{Driver: "mysql", Host: "127.0.0.1", Port: tlsPort(t, "TEST_TLS_MYSQL_PORT", "3308"),
		Database: "testdb", User: "tlsuser", Password: "testpass",
		Mysql: &MysqlOptions{SSL: &MysqlSSL{CA: tlsPEM(t, "ca.pem")}}}
	if err := DBModel.SetConfig(config, DBConfigOptions{WriterConfig: &DBConfig{Database: "testdb"}}); err != nil {
		t.Fatal(err)
	}
	var cipher string
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		return DBModel.WithWriter(ctx, func(ctx context.Context) error {
			out, err := execPayload(ctx, namedStatement("", "SHOW SESSION STATUS LIKE 'Ssl_cipher'", false))
			if err == nil {
				cipher = out.Items[0].Get("Value").AsString()
			}
			return err
		})
	})
	if err != nil || cipher == "" {
		t.Fatalf("the writer's connection: cipher %q, error %v", cipher, err)
	}
}

func tlsPEM(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(tlsFile(name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func mysqlTLSConfig(t *testing.T, host, user string, options *MysqlOptions) ConnectionConfig {
	t.Helper()
	return ConnectionConfig{Driver: "mysql", Host: host, Port: tlsPort(t, "TEST_TLS_MYSQL_PORT", "3308"),
		User: user, Password: "testpass", Database: "testdb", Mysql: options}
}

// @verifies CONF-2-02, FR-020-01
// @verifies FR-020-02
func TestMysqlTLSChecksTheCertificateLive(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	t.Run("mysql", func(t *testing.T) {
		ca, otherCA, no := tlsPEM(t, "ca.pem"), tlsPEM(t, "other-ca.pem"), false
		for _, c := range []struct {
			label, host string
			ssl         *MysqlSSL
			failure     string
		}{
			{"the server's CA", "127.0.0.1", &MysqlSSL{CA: ca}, ""},
			{"another CA", "127.0.0.1", &MysqlSSL{CA: otherCA}, "certificate"},
			{"the system's roots", "127.0.0.1", &MysqlSSL{}, "certificate"},
			{"a name the certificate does not hold", "127.0.0.2", &MysqlSSL{CA: ca}, "certificate"},
			{"the name not checked", "127.0.0.2", &MysqlSSL{CA: ca, VerifyIdentity: &no}, ""},
			{"another CA, the name not checked", "127.0.0.1", &MysqlSSL{CA: otherCA, VerifyIdentity: &no}, "certificate"},
			{"nothing checked", "127.0.0.2", &MysqlSSL{CA: otherCA, RejectUnauthorized: &no}, ""},
			{"no TLS, an account that requires it", "127.0.0.1", nil, "Access denied"},
		} {
			expectConnect(t, c.label, mysqlTLSConfig(t, c.host, "tlsuser", &MysqlOptions{SSL: c.ssl}), c.failure)
		}
	})
}

// @verifies CONF-2-01
func TestMysqlTLSClientCertificateLive(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	ca := tlsPEM(t, "ca.pem")
	expectConnect(t, "with the client certificate", mysqlTLSConfig(t, "127.0.0.1", "certuser",
		&MysqlOptions{SSL: &MysqlSSL{CA: ca, Cert: tlsPEM(t, "client.pem"), Key: tlsPEM(t, "client.key")}}), "")
	expectConnect(t, "without it", mysqlTLSConfig(t, "127.0.0.1", "certuser",
		&MysqlOptions{SSL: &MysqlSSL{CA: ca}}), "Access denied")
}

// @verifies CONF-2, CONF-2-1
func TestMysqlServerPublicKeyLive(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	admin, err := OpenMysql(fmt.Sprintf("pkuser:testpass@tcp(127.0.0.1:%d)/testdb?tls=skip-verify",
		tlsPort(t, "TEST_TLS_MYSQL_PORT", "3308")))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	yes, no := true, false
	for _, c := range []struct {
		label, key string
		retrieval  *bool
		failure    string
	}{
		{"the server's key", "server-public.pem", nil, ""},
		{"a key the server does not hold", "other-public.pem", nil, "Access denied"},
		{"the server's key, retrieval refused", "server-public.pem", &no, ""},
		{"retrieval allowed", "", &yes, ""},
		{"retrieval refused without TLS or a key", "", &no, "AllowPublicKeyRetrieval"},
	} {
		// The server then exchanges the password again instead of answering from its cache.
		if _, err := admin.Exec("FLUSH PRIVILEGES"); err != nil {
			t.Fatal(err)
		}
		options := &MysqlOptions{AllowPublicKeyRetrieval: c.retrieval}
		if c.key != "" {
			options.ServerPublicKey = tlsPEM(t, c.key)
		}
		expectConnect(t, c.label, mysqlTLSConfig(t, "127.0.0.1", "pkuser", options), c.failure)
	}
	expectConnect(t, "retrieval refused over TLS", mysqlTLSConfig(t, "127.0.0.1", "tlsuser",
		&MysqlOptions{SSL: &MysqlSSL{CA: tlsPEM(t, "ca.pem")}, AllowPublicKeyRetrieval: &no}), "")
	for _, retrieval := range []*bool{nil, &no} {
		expectConnect(t, "an empty key", mysqlTLSConfig(t, "127.0.0.1", "pkuser",
			&MysqlOptions{ServerPublicKey: []byte(""), AllowPublicKeyRetrieval: retrieval}), "ServerPublicKey is not PEM")
	}
}

// Each field of MysqlOptions and MysqlSSL: on a database that is not MySQL it fails before anything opens; on MySQL
// the connection with it ends otherwise than the one without it, so it takes effect or fails.
// @verifies FR-020-03
func TestNoTLSSettingIsIgnored_mysql(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("set LITEDBMODEL_TX_ISOLATION=1 and start docker-compose.tls.yml")
	}
	resetDBModel(t)
	ca, otherCA := tlsPEM(t, "ca.pem"), tlsPEM(t, "other-ca.pem")
	cert, key := tlsPEM(t, "client.pem"), tlsPEM(t, "client.key")
	no := false
	ssl := func(s MysqlSSL) MysqlOptions { return MysqlOptions{SSL: &s} }
	none, trusted := MysqlOptions{}, ssl(MysqlSSL{CA: ca})
	cases := []struct {
		field, user, host string
		without           MysqlOptions
		endsWithout       string // "" ⇒ connected
		with              MysqlOptions
		endsWith          string
	}{
		{"SSL", "tlsuser", "127.0.0.1", none, "Access denied", trusted, ""},
		{"CA", "tlsuser", "127.0.0.1", ssl(MysqlSSL{}), "certificate", trusted, ""},
		{"Cert", "tlsuser", "127.0.0.1", trusted, "", ssl(MysqlSSL{CA: ca, Cert: cert}), "key input"},
		{"Cert", "certuser", "127.0.0.1", trusted, "Access denied", ssl(MysqlSSL{CA: ca, Cert: cert, Key: key}), ""},
		{"Key", "tlsuser", "127.0.0.1", trusted, "", ssl(MysqlSSL{CA: ca, Key: key}), "certificate input"},
		{"RejectUnauthorized", "tlsuser", "127.0.0.1", ssl(MysqlSSL{CA: otherCA}), "certificate",
			ssl(MysqlSSL{CA: otherCA, RejectUnauthorized: &no}), ""},
		{"VerifyIdentity", "tlsuser", "127.0.0.2", trusted, "certificate",
			ssl(MysqlSSL{CA: ca, VerifyIdentity: &no}), ""},
		{"ServerPublicKey", "pkuser", "127.0.0.1", none, "",
			MysqlOptions{ServerPublicKey: tlsPEM(t, "other-public.pem")}, "Access denied"},
		{"AllowPublicKeyRetrieval", "pkuser", "127.0.0.1", none, "",
			MysqlOptions{AllowPublicKeyRetrieval: &no}, "AllowPublicKeyRetrieval"},
	}

	fields, covered := map[string]bool{}, map[string]bool{}
	for _, typ := range []reflect.Type{reflect.TypeFor[MysqlOptions](), reflect.TypeFor[MysqlSSL]()} {
		for i := range typ.NumField() {
			fields[typ.Field(i).Name] = true
		}
	}
	for _, c := range cases {
		covered[c.field] = true
	}
	if !maps.Equal(fields, covered) {
		t.Fatalf("the fields %v, the cases cover %v", fields, covered)
	}

	admin, err := OpenMysql(fmt.Sprintf("pkuser:testpass@tcp(127.0.0.1:%d)/testdb?tls=skip-verify",
		tlsPort(t, "TEST_TLS_MYSQL_PORT", "3308")))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	for _, c := range cases {
		if mysqlFieldIsSet(c.without, c.field) || !mysqlFieldIsSet(c.with, c.field) {
			t.Fatalf("%s: the case has to set the field with it alone", c.field)
		}
		for _, driver := range []string{"postgres", "sqlite"} {
			other := DBConfig{Driver: driver, Host: "127.0.0.1", Port: 1, Database: "/nonexistent/db"}
			direct := other
			direct.Mysql = &c.with
			for _, set := range []func() error{
				func() error {
					_, err := BuildRoutingConfig([]ConnectionSetup{{
						Config: ConnectionConfig{Driver: driver, Mysql: &c.with},
						PoolFactory: func(ResolvedConnectionConfig, string) (BuiltPool, error) {
							t.Fatalf("%s on %s: a pool is built", c.field, driver)
							return BuiltPool{}, nil
						},
					}})
					return err
				},
				func() error { return DBModel.SetConfig(direct, DBConfigOptions{}) },
				func() error {
					return DBModel.SetConfig(other, DBConfigOptions{WriterConfig: &DBConfig{Mysql: &c.with}})
				},
			} {
				want := "apply to MySQL only (driver " + driver + ")"
				if err := set(); err == nil || !strings.Contains(err.Error(), want) {
					t.Errorf("%s on %s: %v, want a failure with %q", c.field, driver, err, want)
				}
			}
		}
		for _, e := range []struct {
			label   string
			options MysqlOptions
			failure string
		}{{"without " + c.field, c.without, c.endsWithout}, {"with " + c.field, c.with, c.endsWith}} {
			// The server then exchanges the password again instead of answering from its cache.
			if _, err := admin.Exec("FLUSH PRIVILEGES"); err != nil {
				t.Fatal(err)
			}
			expectConnect(t, e.label, mysqlTLSConfig(t, c.host, c.user, &e.options), e.failure)
		}
	}
}

// mysqlFieldIsSet says whether o gives field, of MysqlOptions or of its SSL, a value.
func mysqlFieldIsSet(o MysqlOptions, field string) bool {
	if v := reflect.ValueOf(o).FieldByName(field); v.IsValid() {
		return !v.IsZero()
	}
	return o.SSL != nil && !reflect.ValueOf(*o.SSL).FieldByName(field).IsZero()
}
