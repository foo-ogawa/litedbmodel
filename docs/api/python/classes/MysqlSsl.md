[API](../README.md) / MysqlSsl

# Class: MysqlSsl

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

The TLS of a MySQL connection (the TS ``mysql2.ssl``). ``ca`` / ``cert`` / ``key`` are PEM file
paths: ``ca`` signs the server's certificate (``None`` ⇒ the system's roots), ``cert`` and ``key`` are
the client's. ``reject_unauthorized=False`` checks nothing; ``verify_identity`` checks that the
certificate names the configured host. Only ``False`` turns either check off.

## Extends

- `NamedTuple`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ca"></a> `ca?` | `Optional[str]` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |
| <a id="cert"></a> `cert?` | `Optional[str]` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |
| <a id="key"></a> `key?` | `Optional[str]` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |
| <a id="reject_unauthorized"></a> `reject_unauthorized?` | `bool` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |
| <a id="verify_identity"></a> `verify_identity?` | `bool` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |

