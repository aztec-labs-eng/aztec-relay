#!/usr/bin/env bash
repo=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
for submodule in ci3 yarn-project/vendor/oxide; do
  if [ "$(git -C "$repo" submodule status "$submodule" | cut -c1)" != " " ]; then
    git -C "$repo" submodule update --init --depth 1 --quiet "$submodule" >&2 || exit 1
  fi
done
[ "${1:-}" = "init" ] && exit 0

source "$repo/ci3/source_bootstrap"

deps() {
  ./l1-contracts/bootstrap.sh deps
  (cd yarn-project && corepack yarn install --immutable)
}

build() {
  parallel --tag --halt now,fail=1 ::: \
    "./l1-contracts/bootstrap.sh all" \
    ./noir-projects/bootstrap.sh \
    "cd yarn-project && corepack yarn install --immutable"
  (cd yarn-project && ./bootstrap.sh build --skip-install)
}

format() {
  ./noir-projects/bootstrap.sh format "$@"
  ./l1-contracts/bootstrap.sh format "$@"
  (cd yarn-project && ./bootstrap.sh format "$@")
}

lint() {
  (cd yarn-project && ./bootstrap.sh lint "$@")
}

test_cmd() {
  local failed=()
  ./noir-projects/bootstrap.sh test "$@" || failed+=(noir-projects)
  ./l1-contracts/bootstrap.sh test "$@" || failed+=(l1-contracts)
  (cd yarn-project && ./bootstrap.sh test "$@") || failed+=(yarn-project)
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "test failures in: ${failed[*]}" >&2
    return 1
  fi
}

e2e() {
  (cd yarn-project && LOG_LEVEL=warn yarn workspace @aztec-relay/end-to-end run test:e2e "$@")
}

ci() {
  build
  format --check
  local jobs=("./bootstrap.sh lint" "./bootstrap.sh test" "./release-image/bootstrap.sh")
  for suite in yarn-project/end-to-end/src/*.test.ts; do
    jobs+=("./bootstrap.sh e2e src/${suite##*/}")
  done
  parallel --tag --halt now,fail=1 ::: "${jobs[@]}"
}

release() {
  ./release-image/bootstrap.sh release
}

# Only remove known build outputs. Untracked source and fixtures are kept.
clean_lite() {
  ./noir-projects/bootstrap.sh clean-lite
  ./l1-contracts/bootstrap.sh clean-lite
  (cd yarn-project && ./bootstrap.sh clean-lite)
}

case "$cmd" in
  ""|build)   build ;;
  deps)       deps ;;
  format)     format "$@" ;;
  lint)       lint "$@" ;;
  test)       test_cmd "$@" ;;
  e2e)        e2e "$@" ;;
  ci)
    export CI=1
    ci
    ;;
  ci-release)
    export CI=1
    semver check "$REF_NAME" || exit 1
    build
    ./release-image/bootstrap.sh
    release
    ;;
  release)    release ;;
  clean|clean-lite) clean_lite ;;
  *)
    echo "Usage: $0 [init|build|deps|format [--check]|lint [<package-dir>...]|test|e2e [<test file>...]|ci|ci-release|release|clean|clean-lite]" >&2
    exit 1
    ;;
esac
