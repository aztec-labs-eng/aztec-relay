# relayer

The relayer watches the `RelayLedger` on Aztec for relay requests, runs on L1 the ones that pay for their cost, and
claims the payment from the `RelayVault`. [SPEC.md](../../SPEC.md) describes the protocol.

## Run

After `./bootstrap.sh`:

```sh
yarn workspace @aztec-relay/relayer start
```

| Variable | Meaning |
|---|---|
| `L1_RPC_URL` | The L1 RPC for every read. It cannot be Flashbots Protect. |
| `RELAYER_PRIVATE_KEY` | The key that sends the relayer's L1 transactions and gets paid. Required unless `WEB3_SIGNER_URL` is set. |
| `WEB3_SIGNER_URL` | Optional: a Web3Signer instance that signs the relayer's L1 transactions. |
| `RELAYER_ADDRESS` | With Web3Signer: the signing address, which also gets paid. |
| `AZTEC_NODE_URL` | The Aztec node to scan for requests. |
| `RELAY_LEDGER` | The `RelayLedger` address on L2. |
| `RELAY_VAULT` | The `RelayVault` address on L1. |
| `RELAYER_STATE_PATH` | Path to a JSON file storing the relayer state. |
| `FLASHBOTS_BLOCK_RANGE` | Optional, mainnet only: how many blocks Flashbots Protect tries a transaction before it drops it. Default 5. |
| `PROVER_NODE_ADMIN_URL` | Optional: a prover node's admin RPC. It enables latency tips, see below. |
| `PROVER_NODE_API_KEY` | Optional: its API key. |
| `PROVING_COST_PER_CHECKPOINT` | With a prover node: the off-chain cost of proving one checkpoint, in AZTEC wei. |
| `PROVING_SECONDS` | With a prover node: how long a proof takes to land on L1. |

On mainnet the relayer sends through Flashbots Protect, which drops a transaction that would revert. On any other
chain it sends through `L1_RPC_URL` to the public mempool.

The relayer claims its payments in batches, to share the transaction's fixed cost. It holds them until 10 are proven,
or until one of them is an hour from its refund.

## Latency tips

A relay request can carry a latency tip, which the vault pays to the first prover of its checkpoint if the proof lands by
`latencyDeadline`. The tip comes with the request's claim or refund. With a prover node, the relayer starts a partial
epoch proof once the tips it covers pay for its gas and `PROVING_COST_PER_CHECKPOINT`. It skips a tip with less than
`PROVING_SECONDS` to its deadline, or one that does not pay for a refund. It runs one proof at a time, at most one per
`PROVING_SECONDS`. It keeps the tips its proofs cover in `RELAYER_STATE_PATH`, and refunds a request whose tip it
earned once the claim window has passed without a claim. It runs such a request itself only if the payment without
the tip covers the run's cost, less the refund that the run saves.

Set on the prover node:

- `PROVER_ID`: the relayer's L1 address.
- `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`: the vault's `TIMESTAMPER`, which records when a proof lands. A proof
  sent straight to the Rollup earns a tip only if a later proof of its epoch goes through the `TIMESTAMPER` by the
  tip's deadline, before the request's claim or refund.
- `PROVER_NODE_DISABLE_FULL_EPOCH_PROVING`, optional: the node proves only what the relayer asks for.

