#!/usr/bin/env bash
# Cargo runs the compiler through this file. It gives every crate a name tag of its own, which also contains what kind of
# computer is building, and the tags decide the order of functions in engine.wasm. So Linux and macOS made different files
# from the same source. Here the tag is only the crate's name and version, which Cargo.lock makes unique.
set -euo pipefail
rustc=$1
shift
args=()
for arg in "$@"; do
  case "$arg" in metadata=*) arg="metadata=${CARGO_PKG_NAME:-}-${CARGO_PKG_VERSION:-}" ;; esac
  args+=("$arg")
done
# The same goes for the folder with code that a package makes while it is built. Of several rules the last one counts.
[ -z "${OUT_DIR:-}" ] || args+=("--remap-path-prefix=$OUT_DIR=/build/$CARGO_PKG_NAME")
case " $* " in
  *" --target wasm32-unknown-unknown "*) exec "$rustc" "${args[@]}" ;;
  *) exec "$rustc" "$@" ;; # What only runs while building.
esac
