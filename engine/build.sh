#!/usr/bin/env bash
# Builds engine.wasm and notes its SHA-256 in src/engine-hash.ts, which the loader compares before running the file.
#
#   ./build.sh          build and write both
#   ./build.sh --check  build, and fail unless the committed file is exactly what comes out
#
# Anyone gets the same bytes: the compiler is pinned (rust-toolchain.toml), so is every package (Cargo.lock), and paths and
# the kind of this computer are taken out (rustc.sh).
set -euo pipefail
cd "$(dirname "$0")"

CARGO_DIR=${CARGO_HOME:-$HOME/.cargo}
SYSROOT=$(rustc --print sysroot)
export CARGO_ENCODED_RUSTFLAGS
CARGO_ENCODED_RUSTFLAGS=$(printf '%s\x1f%s\x1f%s\x1f%s\x1f%s' \
  "--remap-path-prefix=$CARGO_DIR=/cargo" \
  "--remap-path-prefix=$SYSROOT=/rust" \
  "--remap-path-prefix=$PWD=/engine" \
  '--cfg=curve25519_dalek_backend="serial"' \
  '-Clink-arg=-zstack-size=1048576')
export RUSTC_WRAPPER=$PWD/rustc.sh
# From nothing each time: Cargo doesn't notice every change that matters here, and would take over old parts.
rm -rf target/engine
cargo build --release --locked --target-dir target/engine --target wasm32-unknown-unknown --lib

BUILT=target/engine/wasm32-unknown-unknown/release/monero_send_engine.wasm
# Linux has the first of these, macOS the second.
HASH=$({ sha256sum "$BUILT" 2>/dev/null || shasum -a 256 "$BUILT"; } | cut -d' ' -f1)
if [ "${1:-}" = "--check" ]; then
  cmp "$BUILT" ../engine.wasm && grep -q "$HASH" ../src/engine-hash.ts && echo "engine.wasm is what this source builds: $HASH"
  exit
fi
cp "$BUILT" ../engine.wasm
chmod 644 ../engine.wasm
cat > ../src/engine-hash.ts <<TS
/** SHA-256 of engine.wasm. Written by engine/build.sh. */
export const ENGINE_HASH = "$HASH";
TS
echo "$HASH"
