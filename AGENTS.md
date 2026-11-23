# aztec-relay

## Design documentation

The design is in the [Relayers design doc](https://claude.ai/artifact/PytTSTQLjR1FCdRuoUZvnh). [SPEC.md](./SPEC.md)
is the spec.
For implementation tasks, read the code, not the design documents, unless the plan or task cites a document.
The code is authoritative. When a design document conflicts with the code, follow the code and report the mismatch.

## Agent guidance

Treat `AGENTS.md` as the canonical guidance file. Update it instead of `CLAUDE.md`.

## Layout

- `l1-contracts/`: Foundry. `RelayVault` and `RelayExecutor` in `src/core/`.
- `noir-projects/`: Aztec contracts. `relay_ledger_contract` is the `RelayLedger`. Its `relay` module holds the
  types and hashes that the ledger shares with L1.
- `yarn-project/`: TypeScript workspaces. `relay-lib` (encoding, hashing, pricing), `l1-contracts` (generated ABIs),
  `noir-contracts.js` (generated L2 bindings), `relayer`, `end-to-end`.

A request is hashed in Noir, decoded in Solidity and rebuilt in TypeScript. A change to its encoding changes all
three in the same change.

## Development commands

Use the narrowest command that covers the changed layer. Run full `./bootstrap.sh` only when cross-layer generated
outputs are required.

- All dependencies: `./bootstrap.sh deps`.
- L1 build or test: `./l1-contracts/bootstrap.sh build` or `./l1-contracts/bootstrap.sh test`.
- Noir build: `./noir-projects/bootstrap.sh [<package>...]`. Noir test: `./noir-projects/bootstrap.sh test`.
- TypeScript build or test: `(cd yarn-project && yarn workspace <package-name> run build)`; replace `build` with
  `test`. `@aztec-relay/noir-contracts.js` needs the Noir build first. `@aztec-relay/l1-contracts` needs the L1 build
  and then `(cd yarn-project && yarn workspace @aztec-relay/l1-contracts run generate)`, because its `build` does not
  regenerate the ABIs.
- TypeScript e2e: `(cd yarn-project && yarn workspace @aztec-relay/end-to-end run test:e2e)`, after a full
  `./bootstrap.sh`. The suite starts its own anvil and Aztec node. Add `-t <name>` to run one test.
- TypeScript lint: `./bootstrap.sh lint <package-dir>...`; omit package directories for full lint.
- Format: `./bootstrap.sh format`, or `./bootstrap.sh format --check` to check only.

## Aztec toolchain

Build and test scripts use the aztec-up release pinned in `aztec-toolchain.sh` and call only its prefixed binaries
(`aztec`, `aztec-nargo`, `aztec-bb`, `aztec-txe`, `aztec-forge`, `aztec-cast`, `aztec-anvil`). Install with
`aztec-up install <version> && aztec-up use <version>`.

The same version appears in four places, and they move together: `aztec-toolchain.sh`, the `aztec-version` default
of `.github/actions/setup-aztec-toolchain`, the `aztec` git tag in `noir-projects/*/Nargo.toml`, and the
`@aztec-labs/*` and `@aztec-foundation/*` versions in `l1-contracts/package.json` and `yarn-project/`.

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

Do not write unit tests in Noir, forge or jest. The e2e tests are the only tests, one per case. Every test deposits
on L1 and credits on L2 in its setup.

## GitHub workflows

All GitHub workflows must use only pinned GitHub Actions: `uses: owner/repo@<full commit SHA> # vX.Y.Z`.

## Comments and docs

Do not write doc comments: no TSDoc or Noir doc comments.

Do not write comments in Solidity files, other than the license header before `pragma`. Only humans write code
comments in Solidity files.

## Forge environment variables

Calling the `setEnv` cheatcode is banned. Forge runs tests in parallel and they share one process environment, so a
write in one test changes what another test reads at the same time.
