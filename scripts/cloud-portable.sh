#!/usr/bin/env bash
# Portable ADF development profile for a Linux cloud workspace.
# This script deliberately does not alter host isolation, network or sudo settings.
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_root"
workspace_root="${ADF_CLOUD_WORKSPACE:-$(dirname "$repo_root")}"
mode="${1:-verify}"

fail() {
  printf 'ADF cloud setup: %s\n' "$*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "Missing $1; provision it in the Cloud environment setup."
}

case "$mode" in
  prepare|verify|check) ;;
  *) fail "Usage: bash scripts/cloud-portable.sh [prepare|check|verify]" ;;
esac

[[ "$(uname -s)" == Linux ]] || fail "This profile is intended for Linux cloud development."
for command in node pnpm c++ make git; do
  require_command "$command"
done
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)' ||
  fail "Node.js >= 22 is required."

# Resolve tools from explicit overrides, the normal PATH, or the existing
# workspace-owned toolchain cache. No machine-specific path enters the repo.
if [[ -z "${ADF_TEST_CXX:-}" ]]; then
  if command -v clang++ >/dev/null 2>&1; then
    ADF_TEST_CXX="$(command -v clang++)"
  elif [[ -x "$workspace_root/.clang19/bin/clang++" ]]; then
    ADF_TEST_CXX="$workspace_root/.clang19/bin/clang++"
  else
    fail "Clang++ not found. Install Clang through the approved Cloud package setup."
  fi
fi
export ADF_TEST_CXX

if [[ -z "${ADF_PYTHON:-}" ]]; then
  if [[ -x /usr/bin/python3 ]]; then
    ADF_PYTHON=/usr/bin/python3
  else
    ADF_PYTHON="$(command -v python3)" || fail "Python 3 is required."
  fi
fi
export ADF_PYTHON

if ! command -v cargo >/dev/null 2>&1 || ! command -v rustc >/dev/null 2>&1; then
  # Preserve an already provisioned user-level Rust toolchain in this workspace.
  rust_root="${ADF_CLOUD_RUST_ROOT:-$workspace_root/scratch/adf-rust}"
  if [[ -x "$rust_root/cargo/bin/cargo" && -d "$rust_root/rustup/toolchains" ]]; then
    export CARGO_HOME="$rust_root/cargo"
    export RUSTUP_HOME="$rust_root/rustup"
    export PATH="$CARGO_HOME/bin:$PATH"
  fi
fi
require_command rustc
require_command cargo

# The runtime native addons must use headers matching the actual Node runtime.
node_version="$(node -p 'process.versions.node')"
node_bin="$(node -p 'process.execPath')"
cache_headers="$workspace_root/.node-headers/node-v$node_version/include/node"
default_headers="$(dirname "$node_bin")/../include/node"

if [[ -z "${ADF_NODE_INCLUDE_DIR:-}" ]]; then
  if [[ -f "$default_headers/node_api.h" ]]; then
    ADF_NODE_INCLUDE_DIR="$default_headers"
  elif [[ -f "$cache_headers/node_api.h" ]]; then
    ADF_NODE_INCLUDE_DIR="$cache_headers"
  else
    fail "Matching Node $node_version headers not found. Provision official Node headers or set ADF_NODE_INCLUDE_DIR."
  fi
fi
export ADF_NODE_INCLUDE_DIR

[[ -f "$ADF_NODE_INCLUDE_DIR/node_api.h" && -f "$ADF_NODE_INCLUDE_DIR/node_version.h" ]] ||
  fail "ADF_NODE_INCLUDE_DIR must contain node_api.h and node_version.h."
header_version="$(
  awk '/^#define NODE_MAJOR_VERSION / {major=$3}
       /^#define NODE_MINOR_VERSION / {minor=$3}
       /^#define NODE_PATCH_VERSION / {patch=$3}
       END {if (major == "" || minor == "" || patch == "") exit 1; print major "." minor "." patch}' \
    "$ADF_NODE_INCLUDE_DIR/node_version.h"
)" || fail "Unable to determine the Node header version."
[[ "$node_version" == "$header_version" ]] ||
  fail "Node headers $header_version do not match the runtime $node_version."

printf 'ADF cloud toolchain (Portable profile):\n'
node --version
pnpm --version
"$ADF_TEST_CXX" --version | sed -n '1p'
"$ADF_PYTHON" --version
rustc --version
cargo --version
printf 'Node headers: %s\n' "$ADF_NODE_INCLUDE_DIR"

case "$mode" in
  check)
    printf 'Toolchain preflight passed.\n'
    ;;
  prepare)
    pnpm install --frozen-lockfile
    printf 'Cloud project dependencies prepared.\n'
    ;;
  verify)
    pnpm check
    pnpm build
    pnpm typecheck
    pnpm test:portable
    ADF_TEST_PROFILE=portable "$ADF_PYTHON" clients/python/test_conformance.py
    ADF_TEST_PROFILE=portable make -C clients/cpp all test
    ADF_TEST_PROFILE=portable cargo test --offline --manifest-path clients/rust/Cargo.toml -- --skip c4_control_flow
    printf '\nPortable verification passed. Real OS isolation and C4 remain separate acceptance gates.\n'
    ;;
esac
