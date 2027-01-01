# Changelog

Versions follow [semantic versioning](https://semver.org). Before 1.0, a change of the second number can break your code.

## 0.1.0 (not released)

First version.

- Finds a wallet's coins, from every block or from single proven transactions.
- Makes and signs payments to main, integrated and subaddresses, with one recipient or everything the wallet holds.
- Checks every finished payment with separate code before handing it over.
- Asks several nodes and believes only what they say alike (`connect`, or your own `Chain`).
- Keeps a coin's decoys the same between payments.
- Engine: `monero-wallet` 0.2.0, SHA-256 `2d2db32aeb87bd584b5bff7b500b9a6fffef4128ae5ce545a85496386f60f220`.
- The engine builds to the same bytes on macOS and Linux.
