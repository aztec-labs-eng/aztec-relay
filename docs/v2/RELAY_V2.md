# Relay v2

Status: prototype, not audited, not deployed from this repository. Ported from pq-relay (`l1-contracts/src/relay-v2`, `noir/relay_ledger_seq`, merged at pq-relay de3ef17), where it was forked from aztec-relay at d89dfdd. Relay v2 runs next to v1. It does not change the v1 contracts, the v1 ledger or the v1 relayer.

## Contents

- [1. Why](#1-why)
- [2. Components](#2-components)
- [3. Executor](#3-executor)
- [4. Vault](#4-vault)
- [5. Ledger](#5-ledger)
- [6. Relayer](#6-relayer)
- [7. Safety](#7-safety)
- [8. Differences from v1](#8-differences-from-v1)
- [9. Not ported](#9-not-ported)

## 1. Why

In v1 each relayed request costs about 60k gas to execute and about 75k to 82k gas to claim, because the claim sends the full request again with one Outbox path and one receipt path a request. Relay v2 runs requests in batches, commits one root a batch, and settles many requests of many batches in one transaction with one Outbox multiproof an epoch and one receipt multiproof a batch. [gas.md](gas.md) has the measured gas.

## 2. Components

| Layer | v2 | Path |
| --- | --- | --- |
| L1 | `RelayExecutorV2` | `l1-contracts/src/v2/RelayExecutorV2.sol` |
| L1 | `RelayVaultV2` | `l1-contracts/src/v2/RelayVaultV2.sol` |
| L1 | `RelayLibV2` | `l1-contracts/src/v2/RelayLibV2.sol` |
| L2 | `RelayLedgerV2` | `noir-projects/relay_ledger_v2_contract` |
| TypeScript | encoding, receipt tree, multiproofs, settle groups | `yarn-project/relay-lib/src/v2.ts` |
| TypeScript | `RelayerV2` | `yarn-project/relayer/src/relayer_v2.ts` |

v2 keeps v1's `RelayRequest`, `RelayCall` and request id (`RelayLib.requestId`). The v2 contracts compile with `via_ir` (a compilation restriction on `src/v2/**` in `foundry.toml`), because `executeCompact` has too many locals for the legacy pipeline. v1 still compiles without `via_ir`.

## 3. Executor

- `executeBatch(calls)` runs each call and computes a leaf from what ran: `keccak256(keccak256(abi.encode(requestId, app, payee, owed, remainder, status, tip)))`. The payee is the caller of the executor. `owed` is the gas payment at the batch's base fee and price, plus the relay tip and the paid latency tip. `remainder` is the part of the maximum cost that goes back to the app. `tip` is the relay tip plus the paid latency tip.
- A call that reverts does not revert the batch. Status 1: the call ran. Status 2: the call to the payee itself failed (a gated forwarder refused it). Status 0: the call to another target failed. Only status 1 is paid. A request with status 0 or 2 is refunded after the settle window.
- A target can refuse the caller: if a call succeeds and returns exactly the 32-byte value `REFUSE` (`keccak256("aztec-relay.RelayExecutorV2.refuse")`), the batch reverts with `CallRefused(index)`. A revert never refuses.
- Each payee has its own ring of batch commits, 1,024 slots by default and up to 65,536 with `grow(size)`. A commit holds the batch time and `keccak256(root, executedAt)`. A batch writes only into the ring of its caller. `prime(payee, from, to)` fills empty slots once, so later batches overwrite a nonzero slot. The executor does not overwrite a commit younger than `MIN_ROOT_AGE`, which the vault requires to be at least `SETTLE_WINDOW`.
- `settleOnlyBySelf()` sets a flag in all later commits of the payee. The vault then accepts a settle of its batches only from the payee.
- The executor refuses a nested batch (`NestedBatch`) and a request whose maximum cost plus tips is 2^96 or more (`AmountTooLarge`).
- `BatchExecuted(payee, position, root, outcomes)` holds 73 bytes a request: id, gas used, status, owed, remainder, tip.
- `executeCompact(data)` takes requests in a compact form: a table of apps, a table of targets with selectors, then 68 bytes and the args of each request. It does not take preconditions or latency tips.

## 4. Vault

[RELAY_V2_SETTLE.md](RELAY_V2_SETTLE.md) describes settle, withdraw, refund and the bitmap.

- `settle(apps, groups)`: permissionless. One group is one proven epoch. The settler gets `SETTLE_FEE_BPS` of each tip.
- `withdraw(amount, to)`: the payee withdraws any amount of its balance at any time.
- `refund(request, seq, epoch, numCheckpoints, leafIndex, path)`: after the request's last deadline plus `SETTLE_WINDOW`, if the request is not settled.
- `deposit(app, amount)` and `pushRemainder(app)`: as in v1, they send a credit message to the ledger.

## 5. Ledger

`RelayLedgerV2` is a copy of `RelayLedger` with one change: the public debit `_request_relay(app, max_cost, request_id)` gives the request the next sequence number, sends the request's L2-to-L1 message with content `sha256(request_id, seq)` to the vault, and emits `RelayRequested { request_id, seq }`. The private interface (`credit`, `request_relay_<N>_fields`, `balance_of`) does not change, so an app needs no code change, only the new ledger address.

The request encoding is the same in three places, as in v1: `noir-projects/relay_ledger_v2_contract/src/relay.nr`, `l1-contracts/src/v2/RelayLibV2.sol` (`messageContent`) and `yarn-project/relay-lib/src/v2.ts` (`v2MessageContent`).

## 6. Relayer

`RelayerV2` runs when the relayer starts with `RELAY_V2=true` and `RELAY_VAULT` and `RELAY_LEDGER` point at the v2 contracts. Each poll it:

1. Scans `RelayRequested` events of the v2 ledger up to the proposed tip. It decodes each request from its tx and keeps it only if the tx sent the request's message with its sequence number.
2. Runs the due requests in one `executeBatch` of up to 32 requests. It simulates the batch first and leaves out requests that would not have status 1, then sends the batch only if the owed amounts pay for the execute gas and an allowance for the settle.
3. Reads `BatchExecuted` of each mined batch and stores the outcomes of the whole batch, because the receipt multiproof needs all leaves.
4. Settles all executed requests whose epoch root is on L1 in one `settle` transaction, grouped by epoch and batch.
5. Withdraws its balance to `RELAYER_WITHDRAW_TO` when it is at least `RELAYER_MIN_WITHDRAWAL`.

The relayer is the payee: its L1 account calls the executor and gets the balance in the vault. It keeps the executed requests in `RELAYER_STATE_PATH` across restarts.

## 7. Safety

- The settler cannot change an amount, a status, a tip, the app or the payee: the leaf commits to all of them, and the vault checks the receipt multiproof against the payee's ring commit.
- The sequence number is bound to its request by the Outbox proof, because the message content is `sha256(request_id, seq)`. One bit a sequence number makes settle and refund exclusive. A settle skips an item whose bit is set, so a copied settle does not revert the payee's own settle.
- Settle closes at `executedAt + SETTLE_WINDOW`. Refund opens after `lastDeadline + SETTLE_WINDOW`. The executor runs a request only before its deadline, so the windows do not overlap.
- Another party cannot overwrite a payee's commits, because each payee has its own ring. A commit stays for `MIN_ROOT_AGE`, at least the settle window.
- Forge tests: `l1-contracts/test/v2/RelayV2.t.sol` (settle, withdraw, ring, refunds, multiproofs, forged items), `l1-contracts/test/v2/RelayV2Review.t.sol` (the review PoCs that apply to the executor and the vault), `l1-contracts/test/v2/ZkMoneyDropIn.t.sol` (an Oxide-style withdrawal through `RelayWithdrawalAdapter`).

## 8. Differences from v1

- **Latency tips.** In v1 the vault pays a latency tip to the first prover of the request's checkpoint when the proof lands by `latencyDeadline` (through `ProofTimestamper`). In v2 the executor pays the latency tip to the payee when it runs the call at or before `latencyDeadline`. Otherwise the tip goes back to the app with the remainder. v2 has no proof timestamper and no latency-tip claim.
- **Claim.** v1 claims each request with its own Outbox and receipt paths and consumes the Outbox message. v2 settles by epoch with multiproofs and does not consume Outbox messages: the vault keeps its own bitmap by sequence number.
- **Payment.** v1 pays the relayer in the claim. v2 credits a balance in the vault, which the payee withdraws.
- **Failed calls.** In v1 a failed call reverts the batch. In v2 it is recorded with status 0 or 2 and refunded.

## 9. Not ported

These parts of pq-relay's relay v2 depend on pq-relay's post-quantum accounts, its STARK aggregation (EIP-8288 claims) or its gateway, and are not in this repository:

- `PqBundlerV42` and `RunGasV42` (the gated forwarder for v4.2 accounts and its run minimum).
- `RelayCreditRouterV2` (pq-relay's credit app router). Its use of `settleOnlyBySelf` is kept as a general executor feature.
- The v4.2 account tests, the gas and replay harnesses that use pq-relay's accounts (`GasRelayV2`, `Replay*V2`, `GasCreditRouterV2`), and the deploy script `DeployRelayV2.s.sol`.
- The review PoCs about the bundler, the router and the v4.2 accounts. The PoCs about the executor and the vault are in `RelayV2Review.t.sol`.
- The compact form in the relayer. The contracts have `executeCompact`, but `RelayerV2` sends `executeBatch`, because the compact form does not take preconditions or latency tips.
