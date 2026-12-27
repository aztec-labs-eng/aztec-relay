# aztec-relay

## Design documentation

The design is in the [Relayers design doc](https://claude.ai/artifact/PytTSTQLjR1FCdRuoUZvnh). [SPEC.md](./SPEC.md)
is the spec.
For implementation tasks, read the code, not the design documents, unless the plan or task cites a document.
The code is authoritative. When a design document conflicts with the code, follow the code and report the mismatch.

## Agent guidance

Treat `AGENTS.md` as the canonical guidance file. Update it instead of `CLAUDE.md`.

## Request encoding

A request is hashed in Noir (`noir-projects/relay_ledger_contract/src/relay.nr`), decoded in Solidity
(`l1-contracts/src/core/RelayLib.sol`) and rebuilt in TypeScript (`yarn-project/relay-lib/src/request.ts`). A
change to its encoding changes all three in the same change.

## Oxide

All Oxide code is in `l1-contracts/src/oxide`, `yarn-project/oxide` and the `oxide` e2e suite. Outside them, only
docs, the build, deploy and test wiring, and the relayer's `oxide` config mention Oxide, and only the relayer's
`main.ts` imports `@aztec-relay/oxide`. Keep it this way, so that it can be removed in one revert.

## Development commands

Use the narrowest command that covers the changed layer. Run full `./bootstrap.sh` only when cross-layer generated
outputs are required.

- ci3: a submodule at `ci3/`, which the root `bootstrap.sh` sources. `./bootstrap.sh init` brings it to its pinned
  commit.
- Oxide: a submodule at `yarn-project/vendor/oxide`, at the commit that zk.money pins. Its packages are Yarn
  workspaces here. `yarn-project/oxide/scripts/build-vendor.sh` builds them, as part of the TypeScript build. Do not
  run `yarn` inside the submodule.
- All dependencies: `./bootstrap.sh deps`.
- L1 build: `./l1-contracts/bootstrap.sh build`.
- L1 tests: `./l1-contracts/bootstrap.sh test`.
- L1 gas report: `./l1-contracts/bootstrap.sh gas_report` runs the benchmark in `l1-contracts/test/gas` and writes
  `l1-contracts/gas_report.md`. `./l1-contracts/bootstrap.sh gas_report_diff <base ref>` compares it with the one
  committed at `<base ref>`.
- zk.money gas report: `./l1-contracts/bootstrap.sh zkmoney_gas_report <zkmoney checkout>` relays zk.money's real L1
  calls on its pinned mainnet state and writes `l1-contracts/zkmoney_gas_report.md`. The checkout needs zk.money's
  dependencies and its `RelayWithdrawalAdapter`.
- Noir build: `./noir-projects/bootstrap.sh [<package>...]`.
- Noir tests: `./noir-projects/bootstrap.sh test`. It compiles the contracts and runs the TXE tests.
- TypeScript build: `(cd yarn-project && yarn workspace <package-name> run build)`. `@aztec-relay/noir-contracts.js`
  needs the Noir build first. `@aztec-relay/l1-contracts` needs the L1 build and then
  `(cd yarn-project && yarn workspace @aztec-relay/l1-contracts run generate)`, because its `build` does not
  regenerate the ABIs.
- e2e: `(cd yarn-project && yarn workspace @aztec-relay/end-to-end run test:e2e)`, after a full `./bootstrap.sh`.
  Each suite starts its own anvil and Aztec node. `relay_prover` runs a prover node on wall-clock slots, and takes
  about five minutes.
- Relayer image: `./release-image/bootstrap.sh`, after `./bootstrap.sh`. It copies the host's build outputs into the
  image. `./release-image/bootstrap.sh release` pushes it to `$DOCKER_REGISTRY` with `DOCKER_USERNAME` and
  `DOCKER_PASSWORD`, tagged with the version, when `REF_NAME` is a semver tag. `DRY_RUN=1` skips the push.
- CI: `./bootstrap.sh ci` builds and checks format, then runs lint, the unit tests, each e2e suite and the relayer
  image build in parallel. `.github/workflows/ci.yml` runs it on pull requests and pushes to `main`. One e2e suite
  runs with `./bootstrap.sh e2e src/<suite>.test.ts`.
- Release: `./bootstrap.sh ci-release` builds and publishes the relayer image for a `v*` tag, without tests.
  `.github/workflows/release.yml` runs it on `v*` tags.
- Lint: `./bootstrap.sh lint <package-dir>...`; omit package directories for full lint.
- Format: `./bootstrap.sh format`, or `./bootstrap.sh format --check` to check only.

## Aztec toolchain

Build and test scripts use the aztec-up release pinned in `aztec-toolchain.sh` and call only its `aztec-` prefixed
binaries, such as `aztec-nargo` and `aztec-forge`. Install with `aztec-up install <version> && aztec-up use <version>`.

The same version appears in four places, and they move together: `aztec-toolchain.sh`, the `aztec-version` default
of `.github/actions/setup-aztec-toolchain`, the `aztec` git tag in `noir-projects/*/Nargo.toml`, and the
`@aztec-labs/*` and `@aztec-foundation/*` versions in `l1-contracts/package.json` and `yarn-project/`. The Oxide
submodule must be at a commit that uses the same version.

## Simplicity

Keep the code simple and free of excessive abstractions.

## Sentinel values

Do not use sentinel values, such as zero for "none", where an optional type can say it. Use `Option` in Noir and
an optional property in TypeScript.

## Noir contracts

Private execution is cheaper than public execution: the user proves it, and it costs no public gas. Whatever can run
in private runs there. A public function does only what needs public state, such as reading and writing an app's
balance.

## Tests

Do not write Typescript unit tests - only write unit tests for contracts.

Typescript code will only get tested by an e2e test.

## GitHub workflows

All GitHub workflows must use only pinned GitHub Actions: `uses: owner/repo@<full commit SHA> # vX.Y.Z`.

## Comments

Do not write comments in any file, including doc comments, unless a human asks for one. The license header
before `pragma` in Solidity files is the only exception.

## Docs and specs

Be VERY VERY CONCISE when it comes any docs or specs you produce
