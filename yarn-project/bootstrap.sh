#!/usr/bin/env bash
# Owns the dev workflow for the @aztec-relay/* TypeScript workspaces. Subcommands:
#   ./bootstrap.sh                 — install, generate L1 ABIs and L2 bindings, build all
#   ./bootstrap.sh build [--skip-install]
#   ./bootstrap.sh format [--check] [<pkg>...]
#   ./bootstrap.sh lint [<pkg>...]
#   ./bootstrap.sh lint:fix
#   ./bootstrap.sh test            — `yarn run test` in every workspace that defines one, except end-to-end
#   ./bootstrap.sh clean-lite      — remove build outputs and generated code; keeps node_modules/
# Run `noir-projects/bootstrap.sh` and `l1-contracts/bootstrap.sh build` first if their sources changed.
set -euo pipefail
cd "$(dirname "$0")"

function build {
  if [ "${1:-}" = "--skip-install" ]; then
    shift
  else
    echo "→ Installing yarn deps"
    corepack enable
    yarn install
  fi
  if [ "$#" -gt 0 ]; then
    echo "Unknown build flag: $1" >&2
    return 1
  fi
  echo "→ Building the vendored Oxide packages"
  ./oxide/scripts/build-vendor.sh
  # @aztec-relay/l1-contracts has gitignored ABI files (src/abis/*.ts) generated from dist/l1_contracts/artifacts.
  # Generate them before tsc walks the workspaces so they exist on a fresh checkout.
  echo "→ Generating @aztec-relay/l1-contracts ABI bindings"
  (cd l1-contracts && yarn generate)
  # @aztec-relay/noir-contracts.js generates its L2 bindings from noir-projects artifacts in its own `build` step.
  echo "→ Building all workspaces"
  yarn workspaces foreach -A --parallel --topological-dev --include '@aztec-relay/*' run build
}

function format {
  local arg="-w"
  local packages=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --check)    arg="--check" ;;
      -w|--write) arg="-w" ;;
      -*)
        echo "Unknown flag: $1" >&2
        return 1
        ;;
      *) packages+=("$1") ;;
    esac
    shift
  done

  local paths=()
  if [ ${#packages[@]} -eq 0 ]; then
    paths=(./*/src)
  else
    for pkg in "${packages[@]}"; do
      [ -d "./$pkg/src" ] || { echo "Error: Package '$pkg' not found or has no src directory" >&2; return 1; }
      paths+=("./$pkg/src")
    done
  fi

  [ -x ./node_modules/.bin/prettier ] || { echo "prettier not installed; run \`yarn install\` first" >&2; return 1; }

  find "${paths[@]}" -type f -regex '.*\.\(json\|js\|mjs\|cjs\|ts\)$' -print0 |
    xargs -0 --no-run-if-empty ./node_modules/.bin/prettier --log-level warn "$arg"
}

LINT_NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=4096"

function lint {
  local package_dirs=()
  local failed=()

  if [ "$#" -gt 0 ]; then
    for selector in "$@"; do
      [ -d "./$selector/src" ] || { echo "Error: Package '$selector' not found or has no src directory" >&2; return 1; }
      package_dirs+=("$selector")
    done
  else
    while IFS= read -r line; do
      local location name
      location=$(echo "$line" | sed -n 's/.*"location":"\([^"]*\)".*/\1/p')
      name=$(echo "$line" | sed -n 's/.*"name":"\(@aztec-relay\/[^"]*\)".*/\1/p')
      [ -n "$name" ] && package_dirs+=("$location")
    done < <(yarn workspaces list --json)
  fi

  for package_dir in "${package_dirs[@]}"; do
    local pkg
    pkg=$(node -p "require('./$package_dir/package.json').name")
    if ! node -e "process.exit(require('./$package_dir/package.json').scripts?.lint?0:1)"; then
      echo "==> skip $pkg (no lint script)"
      continue
    fi
    echo "==> lint $pkg"
    if ! NODE_OPTIONS="$LINT_NODE_OPTIONS" yarn workspace "$pkg" run lint; then
      failed+=("$pkg")
      rm -f "$package_dir/.eslintcache"
    fi
  done

  if [ "${#failed[@]}" -gt 0 ]; then
    echo "lint failures in: ${failed[*]}" >&2
    return 1
  fi
}

function lint_fix {
  NODE_OPTIONS="$LINT_NODE_OPTIONS" yarn workspaces foreach -A --include '@aztec-relay/*' run lint:fix
}

# Runs the `test` script of every workspace that defines one, skipping @aztec-relay/end-to-end (its tests live
# behind `test:e2e`). Continues across workspaces on failure, then exits non-zero if any failed.
function test_cmd {
  local failed=()
  while IFS= read -r line; do
    local loc name
    loc=$(echo "$line" | sed -n 's/.*"location":"\([^"]*\)".*/\1/p')
    name=$(echo "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
    case "$name" in @aztec-relay/*) ;; *) continue ;; esac
    [ "$name" = "@aztec-relay/end-to-end" ] && continue
    node -e "process.exit(require('./$loc/package.json').scripts?.test?0:1)" || continue
    echo "==> test $name"
    yarn workspace "$name" run test || failed+=("$name")
  done < <(yarn workspaces list --json)
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "yarn test failures in: ${failed[*]}" >&2
    return 1
  fi
}

function clean_lite {
  echo "→ Removing per-workspace dest/ build outputs"
  rm -rf ./*/dest
  echo "→ Removing generated L1 ABIs and L2 bindings"
  rm -rf l1-contracts/src/abis
  rm -rf noir-contracts.js/src noir-contracts.js/artifacts noir-contracts.js/codegenCache.json
}

cmd="${1:-}"
shift || true

case "$cmd" in
  "")         build ;;
  build)      build "$@" ;;
  format)     format "$@" ;;
  lint)       lint "$@" ;;
  lint:fix)   lint_fix ;;
  test)       test_cmd ;;
  clean|clean-lite) clean_lite ;;
  *)
    echo "Unknown command: $cmd" >&2
    echo "Usage: $0 [build [--skip-install]|format [--check] [<pkg>...]|lint [<pkg>...]|lint:fix|test|clean-lite]" >&2
    exit 1
    ;;
esac
