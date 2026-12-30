[API](../README.md) / AcquiredConnection

# Class: AcquiredConnection

Defined in: [AcquiredConnection.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/AcquiredConnection.php)

The writer connection of a database, taken by the application for transactions (the option `connection` of
{@see DBModel::transaction()}) so that connections are taken in the order of the calls. The request scope keeps it.

## Methods

### release()

```php
public function release(?Throwable $error = null): void
```

Defined in: [AcquiredConnection.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/AcquiredConnection.php)

End the use of the connection, once, however often it is called: it stays with the request scope. With a failure it is
dropped, and what follows in the scope runs on another one.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `error?` | `?Throwable` | **Default** `null` |

#### Returns

`void`

