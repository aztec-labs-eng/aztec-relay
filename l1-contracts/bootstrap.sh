#!/usr/bin/env bash
# Local L1 dependency, contract, format, and test commands.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd .. && pwd)"

# shellcheck source=../aztec-toolchain.sh
source "$ROOT/aztec-toolchain.sh"

deps() {
  corepack yarn install --immutable
}

ensure_deps() {
  "$ROOT/bootstrap.sh" init
  [ -f node_modules/@aztec-foundation/l1-artifacts/package.json ] || deps
}

build() {
  ensure_deps
  require_aztec_toolchain aztec-forge
  aztec-forge build --sizes
}

format() {
  require_aztec_toolchain aztec-forge
  if [ "${1:-}" = --check ]; then
    aztec-forge fmt --check
  else
    aztec-forge fmt
  fi
}

test_cmd() {
  ensure_deps
  require_aztec_toolchain aztec-forge
  aztec-forge test "$@"
}

clean_lite() {
  rm -rf .cache "$ROOT/dist/l1_contracts/artifacts"
}

cmd="${1:-all}"
shift || true
case "$cmd" in
  all)        deps; build ;;
  deps)       deps ;;
  build)      build ;;
  format)     format "$@" ;;
  test)       test_cmd "$@" ;;
  clean|clean-lite) clean_lite ;;
  *)
    echo "Usage: $0 [all|deps|build|format [--check]|test|clean|clean-lite]" >&2
    exit 1
    ;;
esac
