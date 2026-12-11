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

Relay v2 ([docs/v2/RELAY_V2.md](../../docs/v2/RELAY_V2.md)) uses these too:

| Variable | Meaning |
|---|---|
| `RELAY_V2` | `true` runs the v2 relayer. `RELAY_LEDGER` is then a `RelayLedgerV2` and `RELAY_VAULT` a `RelayVaultV2`. |
| `RELAYER_WITHDRAW_TO` | Optional, v2: the address that gets the relayer's settled balance. Without it the balance stays in the vault. |
| `RELAYER_MIN_WITHDRAWAL` | Optional, v2: the smallest balance, in AZTEC wei, that the relayer withdraws. Default 0. |

The v2 relayer has no prover node mode: in v2 the executor pays a latency tip when the call runs by `latencyDeadline`.

On mainnet the relayer sends through Flashbots Protect, which drops a transaction that would revert. On any other
chain it sends through `L1_RPC_URL` to the public mempool.

## Latency tips

A relay request can carry a latency tip, which the vault pays to the first prover of its checkpoint if the proof lands by
`latencyDeadline`. With a prover node, the relayer starts a partial epoch proof once the tips it covers pay for its gas
and `PROVING_COST_PER_CHECKPOINT`. It skips a tip with less than `PROVING_SECONDS` to its deadline, or one that does
not pay for its own claim. It runs one proof at a time, at most one per `PROVING_SECONDS`, and claims the tips once the
proof lands.

Set on the prover node:

- `PROVER_ID`: the relayer's L1 address.
- `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`: the vault's `TIMESTAMPER`, which records when a proof lands. A proof
  sent straight to the Rollup earns a tip only if a later proof of its epoch goes through the `TIMESTAMPER` by the
  tip's deadline.
- `PROVER_NODE_DISABLE_FULL_EPOCH_PROVING`, optional: the node proves only what the relayer asks for.

The relayer keeps tips in memory. After a restart it finds those of unproven blocks again, but loses one whose proof
landed before the restart and whose claim did not.

