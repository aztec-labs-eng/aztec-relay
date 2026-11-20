# MVP

The MVP proves the whole flow on a local network. An app deposits AZTEC, and its users request two relays: a
sweep-style call and an exit. A standalone relayer runs both and gets paid in AZTEC. A request that nobody runs is
refunded to the app's L2 balance.

The [Relayers design doc](https://claude.ai/artifact/PytTSTQLjR1FCdRuoUZvnh) is the core description of the system.
Only the part of it that this file scopes is implemented, not the whole design.

## Scope

| Component | In the MVP | Deferred |
| --- | --- | --- |
| `RelayLedger` | `credit`; `request_relay` with one 512 B tier, where the ledger hashes the calldata, nullifies the request id, sends the L2-to-L1 message and emits the marker; the public halves `_credit` and `_request_relay`; `balance_of` | `withdraw`, the 2 KB tier |
| `RelayExecutor` | `executeBatch`, which reverts when any call fails; one receipt root per batch; pricing from `block.basefee` and `getEthPerFeeAsset`; `gasUsed` floored at zero | Paying the relayer for a reverted call, proposer gating |
| `RelayVault` | `deposit`, batched `claim`, `refund`, `pushRemainder`, and `initialize(ledger)`, set once | `withdraw` |
| `relay-lib` (TS) | Calldata packing, request id, credit content, payload decoder | |
| `relayer` | A proof of concept: discover, verify, wait, simulate, execute and claim, with its state in memory | State that survives a restart, Flashbots Protect (testnet uses the public mempool), URL fetching |
| `end-to-end` | The tests below | |

Out of the MVP: latency tips, ERC20 balance preconditions, the HTTP endpoint, the `UniversalRelayPool`, the
extensions of the design doc, and batching L1 targets.

## Noir contracts

Private execution is cheaper than public execution: the user proves it, and it costs no public gas. Whatever can run
in private runs there. A public function does only what needs public state, such as reading and writing an app's
balance.

## Request payloads

`RelayLedger` uses the free DA approach of oxide's `Broadcaster`:

- `request_relay` is private. It enqueues a public call to the ledger's own `_request_relay`, and passes the whole
  request payload as that call's arguments.
- `_request_relay` declares only `app` and `maxCost`. It debits the balance and emits an empty `RelayRequested`
  marker. It never reads the rest of the payload.
- The payload stays in the tx object, which nodes serve from the checkpoint until the tx is finalized. It never
  reaches blobs, so it costs no DA gas.
- The relayer watches for the marker, fetches the tx from a node, and decodes the payload from the arguments of the
  enqueued public call, as oxide's relayer does. The layout is in `engineering-design-docs/request-encoding.md`.

## Changes to the current interfaces

1. **The executor does not check the Outbox message.** `outboxMessage` becomes a hint in the L2 payload only, like
   the `MessageInOutbox` condition of oxide's Broadcaster. The relayer waits for the proof off-chain.
   - It is safe in v1: the relayer is never paid for a reverted call, and `executeBatch` reverts as a whole, so
     Flashbots Protect drops the transaction on mainnet. The portal checks the message again when it consumes it, so
     the 14k-gas check only buys an earlier failure.
   - `RelayRequest` and `RelayCall` lose `outboxMessage` and its witness. The receipt binds
     `(requestId, target, prefixHash, gasLimit)`.
2. **One calldata tier, 512 B.** It covers an exit (about 100 B) and a sweep. The 2 KB tier comes when a target needs
   it.
3. **No `withdraw` yet**, on either layer. Apps recover their change with `pushRemainder`.
4. **The marker stays empty.** Apps store their own requests, which they need for a refund. The e2e tests do this.
5. **`RelayVault.initialize(ledger)` is added.** The ledger's L2 address depends on the vault's address, and the
   vault needs the ledger's, so one side is set after deployment. Deployment order: executor, vault, ledger, then
   `initialize`.
6. **No `createdAt`.** A request has no creation time, and `claim` checks only that the receipt time is not after
   the deadline. The receipt binds the request id, so the lower bound only stopped a requester from running its own
   request before sending it, which gains nothing. A pruned checkpoint can then no longer move the creation time
   past the receipt.

## Relayer architecture

The relayer is a proof of concept. It exists so that the rest of the system can be built and tested end to end, and
it is not made for production.

It is oxide's `oxide-relayer` cut down to one deployment: one process, one L1 signer and one loop. Each poll runs
Sync, Execute and Claim in order.

| Component | What it does |
| --- | --- |
| Sync | Reads the `RelayRequested` markers, fetches each tx from the node, decodes and verifies the payload, and keeps the request in memory. |
| Execute | Checks that a request can run, simulates `executeBatch`, and sends it when the payment covers the cost. |
| Claim | Puts the executed requests that a proof covers into one `RelayVault.claim`. |
| `relay-lib` | The pure parts that the relayer shares with the e2e tests: decoding, hashing, call building and pricing. |

## Relayer state

A sweep runs once its checkpoint is on L1, and is claimed only after a proof covers it. An exit is executed and
claimed in one transaction. The relayer keeps its state in memory, so a relayer that restarts between executing a
sweep and claiming it loses that payment. The MVP accepts this. A store that survives a restart comes with a
production relayer.

## Tests

There are no unit tests in Noir, forge or jest. The e2e tests are the only tests, one per case. Every test deposits
on L1 and credits on L2 in its setup.

| Test | What it checks |
| --- | --- |
| Sweep | A request with no Outbox message, to a mock target, runs once its checkpoint is on L1, and is claimed after the proof. The relayer gets the gas cost plus the tip, and the change goes to the app's remainder. |
| Exit | An exit through the `TokenPortal` runs after the proof, and the relayer executes and claims it in one transaction. |
| Refund | A request that nobody runs is refunded after its deadline plus the claim window, and `pushRemainder` credits the amount back to the app's L2 balance. |
| Paid or refunded | A refund of a claimed request reverts, and a claim of a refunded request reverts. |
| Repeated salt | A second request with the same salt reverts. |
| Insufficient balance | A request above the app's balance reverts, and no message reaches L1. |

The MVP is done when all of them pass.

## Docs

No docs are written: no NatSpec, TSDoc or Noir doc comments.

## Milestones

1. **`relay_lib` and `RelayLedger`.**
2. **`RelayExecutor` and `RelayVault`**, ported from the `relay-v2` prototype (aztec-packages branch
   `spl/relay-part4-gas`, under `l1-contracts/src/relay-v2`) and adapted to `sha256ToField` hashes and batches that
   revert as a whole.
3. **`relay-lib` (TS).**
4. **Deployment helpers and the e2e harness**, with anvil and an Aztec node per suite, as in oxide. The test code acts
   as the relayer, and every test passes.
5. **The `relayer` service**, which replaces the test code as the relayer. Every test still passes.
6. **Deployment to testnet.**

## Risks to check first

- **Reading the payload.** The relayer reads the calldata of an enqueued public call from the tx object, with
  `tx.getPublicCallRequestsWithCalldata()`. oxide's relayer reads its broadcasts the same way.
- **The claim witness.** The node's `getL2ToL1MembershipWitness`, which oxide's relayer already uses for exits.
- **Execute and claim in one transaction.** In the `relay-v2` prototype, `claim` takes `gasUsed` and the receipts
  root as arguments, and both exist only after the execution. A multicall must take them from the simulation, and it
  reverts when the mined call uses different gas, for example when the exit recipient gets its first tokens in
  between. A function that executes and claims in one call avoids this. This has to be decided in milestone 2.
- **`getEthPerFeeAsset` on testnet.** The design doc says that the oracle does not work on Sepolia, so the testnet
  vault needs a fallback price. This has to be decided before milestone 6.
