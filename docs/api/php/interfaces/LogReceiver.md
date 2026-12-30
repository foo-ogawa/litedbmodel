[API](../README.md) / LogReceiver

# Interface: LogReceiver

Defined in: [LogReceiver.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LogReceiver.php)

What the `logger` of {@see DBModel::setConfig()} receives the library's log messages with. The methods have the
names and arguments of PSR-3, so a PSR-3 logger is passed as it is: any object with these four methods is
accepted (it does not have to implement this interface).

## Methods

### debug()

```php
public function debug(Stringable|string $message, array $context = []): void
```

Defined in: [LogReceiver.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LogReceiver.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `message` | `Stringable\|string` |  |
| `context?` | `array` | **Default** `[]` |

#### Returns

`void`

***

### info()

```php
public function info(Stringable|string $message, array $context = []): void
```

Defined in: [LogReceiver.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LogReceiver.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `message` | `Stringable\|string` |  |
| `context?` | `array` | **Default** `[]` |

#### Returns

`void`

***

### warning()

```php
public function warning(Stringable|string $message, array $context = []): void
```

Defined in: [LogReceiver.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LogReceiver.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `message` | `Stringable\|string` |  |
| `context?` | `array` | **Default** `[]` |

#### Returns

`void`

***

### error()

```php
public function error(Stringable|string $message, array $context = []): void
```

Defined in: [LogReceiver.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/LogReceiver.php)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `message` | `Stringable\|string` |  |
| `context?` | `array` | **Default** `[]` |

#### Returns

`void`

