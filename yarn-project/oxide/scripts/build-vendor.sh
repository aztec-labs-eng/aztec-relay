#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

source ../aztec-toolchain.sh

oxide=vendor/oxide
packages=(
  oxide-lib-tee
  oxide-lib
  noir-contracts.js
  l1-contracts
  refund-proof
  oxide-client
  tee-enclave
  snapshot-service
  deploy-lib
  end-to-end
)

key=$(git -C "$oxide" rev-parse HEAD && git hash-object oxide/scripts/build-vendor.sh yarn.lock)
stamp=$oxide/dist/.aztec-relay-build
if [ "$(cat "$stamp" 2>/dev/null)" = "$key" ]; then
  exit 0
fi
rm -f "$stamp"

require_aztec_toolchain aztec-forge
(
  cd "$oxide/l1-contracts"
  corepack yarn install --immutable
  bash fetch_solidity_deps.sh
  aztec-forge build --skip test --quiet
)
node "$oxide/yarn-project/l1-contracts/scripts/gen_abis.mjs"

pins=$(mktemp -d)
trap 'rm -rf "$pins"' EXIT
tar -xzf "$oxide/noir-projects/pinned-noir-artifacts.tar.gz" -C "$pins"
for dir in "$pins"/*/; do
  target=$oxide/noir-projects/$(basename "$dir")/target
  mkdir -p "$target"
  cp "$dir"*.json "$target/"
done

(
  cd "$oxide/yarn-project/noir-contracts.js"
  rm -rf artifacts src
  mkdir -p artifacts src
  for artifact in ../../noir-projects/*/target/*-*.json; do
    name=$(basename "$artifact" .json)
    cp "$artifact" "artifacts/$name.json"
    cat >"artifacts/$name.d.json.ts" <<'DECL'
import { type NoirCompiledContract } from '@aztec-labs/aztec.js/abi';
const circuit: NoirCompiledContract;
export = circuit;
DECL
  done
  node --no-warnings ../../../../node_modules/@aztec-labs/builder/dest/bin/cli.js codegen --force -o ./src artifacts
)

for package in "${packages[@]}"; do
  dir=$oxide/yarn-project/$package
  config=$dir/tsconfig.build.json
  [ -f "$config" ] || config=$dir/tsconfig.json
  rm -rf "$dir/dest"
  node_modules/.bin/tsc -p "$config"
done

echo "$key" >"$stamp"
