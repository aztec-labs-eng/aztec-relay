# aztec-relay

Apps on Aztec L2 pay relayers to run calls on L1, and the relayers get AZTEC on L1. Thus a user does not pay L1 gas from an address that identifies them, for example for an exit or a deposit sweep.

## How it works

There are three contracts:

| Contract | Layer | Role |
| --- | --- | --- |
| `RelayVault` | L1 | Holds the AZTEC that each app deposits. Pays relayer claims and app refunds. |
| `RelayLedger` | L2 | Keeps the balance of each app. Sends each relay request as an L2-to-L1 message. |
| `RelayExecutor` | L1 | Holds no funds. Checks the precondition of each request, runs the call, prices the gas that the call used in AZTEC, and stores a receipt if the call succeeds. |

The flow is:

1. The app deposits AZTEC in the `RelayVault`.
2. The vault credits the app in the `RelayLedger` through the Inbox.
3. The app requests a relay, usually from its FPC.
4. The `RelayLedger` debits the app by the maximum cost of the request, and sends the request message.
5. A relayer runs the request through the `RelayExecutor` when a checkpoint includes the request and its precondition is true. A sweep does not wait for a proof. An exit waits for a proof.
6. When a proof covers the request, the relayer claims a batch of executions. The vault pays the relayer and keeps the change for the app.
7. If no relayer claims a request, the app gets a refund after the deadline plus a claim window.

The vault consumes the request message in the Outbox, and a message can be consumed only once. Thus a request is paid or refunded, never both.

## Status

Scaffold. The build, test and CI setup works, and the contracts and packages are still empty.

## Layout

| Directory | What it holds |
| --- | --- |
| `l1-contracts/` | Foundry project. `RelayVault` and `RelayExecutor` in `src/core/`. |
| `noir-projects/` | `relay_ledger_contract` (the `RelayLedger`), `relay_lib` (types and hashes shared with L1), and `sponsor_fpc_test_contract` (an app FPC for tests). |
| `yarn-project/` | `relay-lib` (encoding, hashing, pricing), `l1-contracts` (generated ABIs), `noir-contracts.js` (generated L2 bindings), `relayer`, `end-to-end`. |
| `engineering-design-docs/` | Index of the design docs, and the request encoding. |

## Development

Install the Aztec toolchain pinned in `aztec-toolchain.sh` with `aztec-up install 6.0.0 && aztec-up use 6.0.0`. You also need Node 24 with corepack, and GNU parallel.

```sh
./bootstrap.sh          # install, build noir → l1 → yarn
./bootstrap.sh test     # noir, forge and jest tests
./bootstrap.sh format --check
./bootstrap.sh lint
```

[AGENTS.md](./AGENTS.md) lists the narrower commands for each layer.

## Design

[Relayers design doc](https://claude.ai/artifact/PytTSTQLjR1FCdRuoUZvnh) (draft, November 2026).
