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
| `RELAYER_PRIVATE_KEY` | The key that sends the relayer's L1 transactions and gets paid. |
| `AZTEC_NODE_URL` | The Aztec node to scan for requests. |
| `RELAY_LEDGER` | The `RelayLedger` address on L2. |
| `RELAY_VAULT` | The `RelayVault` address on L1. |
| `RELAYER_STATE_PATH` | The state file, see below. |
| `FLASHBOTS_BLOCK_RANGE` | Optional, mainnet only: how many blocks Flashbots Protect tries a transaction before it drops it. Default 5. |

On mainnet the relayer sends through Flashbots Protect, which drops a transaction that would revert. On any other
chain it sends through `L1_RPC_URL` to the public mempool.

## State file

The relayer is paid in two L1 transactions: `executeBatch` runs a request, and `claim` pays for it once the request's
L2 block is proven. The claim needs the whole request, and the Aztec node drops it once the block is finalized. So the
relayer keeps each request that it ran with `executeBatch` in a JSON file until it claims it. After a restart it
reads everything else from the chain again.

- It saves a record before it broadcasts the transaction, so a stop or a crash does not lose the claim.
- It deletes a record when the claim lands, when the request was refunded, when the transaction did not run the
  request, or once `deadline + CLAIM_WINDOW` has passed without a proof.
- A missing file is an empty state. The directory must exist and be writable: the relayer writes the file at startup.

Keep the file on a persistent volume. Give each relayer key its own file, and never share one between processes. A
relayer started on another key's file deletes that key's records, because it cannot claim them.
