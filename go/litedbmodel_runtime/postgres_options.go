// The TLS settings of a PostgreSQL connection (the TS `DBConfig.postgres`). Without them pgx reads PGSSLMODE and
// the other libpq environment variables.

package litedbmodel_runtime

// PostgresOptions are the PostgreSQL-only settings of a [ConnectionConfig].
// @implements CONF-5
type PostgresOptions struct {
	// SSL connects over TLS only, whatever PGSSLMODE says; a server without TLS fails the connection. nil ⇒
	// PGSSLMODE and the other libpq environment variables decide.
	SSL *PostgresSSL
}

// PostgresSSL is the TLS of a PostgreSQL connection, with the fields of [MysqlSSL]. CA, Cert and Key are PEM;
// a nil CA is the system's roots. The certificate and the host name it names are checked unless the field says
// false.
// @implements CONF-5
type PostgresSSL MysqlSSL
