#!/usr/bin/env bash
# Run from any directory with an explicit Rust toolchain on PATH.
set -euo pipefail
root="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
for crate in transfer-core http-transfer task-store source-resolver account-client retry-policy legacy-import acceleration-policy; do
  printf '\n== %s ==\n' "$crate"
  cargo fmt --manifest-path "$root/crates/$crate/Cargo.toml" -- --check
  cargo test --locked --manifest-path "$root/crates/$crate/Cargo.toml"
  cargo clippy --locked --manifest-path "$root/crates/$crate/Cargo.toml" --all-targets -- -D warnings
done
printf '\n== native host ==\n'
cargo fmt --manifest-path "$root/src-tauri/Cargo.toml" -- --check
cargo test --locked --manifest-path "$root/src-tauri/Cargo.toml"
cargo clippy --locked --manifest-path "$root/src-tauri/Cargo.toml" --all-targets -- -D warnings
