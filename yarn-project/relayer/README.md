# relayer

The relayer watches the `RelayLedger` on Aztec for relay requests, runs on L1 the ones that pay for their cost, and
claims the payment from the `RelayVault`. It also refunds the requests that nobody claims. [SPEC.md](../../SPEC.md)
describes the protocol.

## Run

After `./bootstrap.sh`:

```sh
yarn workspace @aztec-relay/relayer start
```

| Variable                      | Meaning                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `L1_RPC_URL`                  | The L1 RPC for every read. It cannot be Flashbots Protect.                                                   |
| `RELAYER_PRIVATE_KEY`         | The key that sends the relayer's L1 transactions and gets paid. Required unless `WEB3_SIGNER_URL` is set.    |
| `WEB3_SIGNER_URL`             | Optional: a Web3Signer instance that signs the relayer's L1 transactions.                                    |
| `RELAYER_ADDRESS`             | With Web3Signer: the signing address, which also gets paid.                                                  |
| `AZTEC_NODE_URL`              | The Aztec node to scan for requests.                                                                         |
| `RELAY_LEDGER`                | The `RelayLedger` address on L2.                                                                             |
| `RELAY_VAULT`                 | The `RelayVault` address on L1.                                                                              |
| `RELAYER_STATE_PATH`          | Path to a JSON file storing the relayer state.                                                               |
| `FLASHBOTS_BLOCK_RANGE`       | Optional, mainnet only: how many blocks Flashbots Protect tries a transaction before it drops it. Default 5. |
| `MIN_RELAY_PROFIT`            | Optional: the least a request's relay tip must leave after the claim or refund, in wei of ETH. Default 0.    |
| `PROVER_NODE_ADMIN_URL`       | Optional: a prover node's admin RPC. It enables latency tips, see below.                                     |
| `PROVER_NODE_API_KEY`         | Optional: its API key.                                                                                       |
| `PROVING_COST_PER_CHECKPOINT` | With a prover node: the off-chain cost of proving one checkpoint, in AZTEC wei.                              |
| `PROVING_SECONDS`             | With a prover node: how long a proof takes to land on L1.                                                    |
| `OFAC_SCREENING`              | Optional: `false` turns off the check against OFAC's sanctions list, see below. On by default.               |
| `OFAC_LIST_URL`               | Optional: another copy of OFAC's `SDN.XML`.                                                                  |
| `PREDICATE_API_KEY`           | Optional: a Predicate API key. It turns on the check against a Predicate policy, see below.                  |
| `PREDICATE_VERIFICATION_HASH` | With Predicate: the id of the policy.                                                                        |
| `PREDICATE_CHAIN`             | With Predicate: its name for the L1, `ethereum` or `sepolia`.                                                |
| `OXIDE_ENCLAVE_URL`           | Optional: an Oxide enclave. It turns on Oxide withdrawals, see below.                                        |
| `OXIDE_WITHDRAWER`            | With Oxide: the `OxideWithdrawer` address.                                                                   |

On mainnet the relayer sends through Flashbots Protect, which drops a transaction that would revert. On any other
chain it sends through `L1_RPC_URL` to the public mempool.

## Claims

The relayer claims each payment in a later transaction, and has at least 24 hours to do so, so it waits for cheap L1
gas. It claims every proven request when the next block's base fee is at or below the claim base fee: the 10th
percentile of the base fees of the last 7 × 1,024 blocks, about 24 hours. It reads the claim base fee every 5 minutes.
A request an hour from its refund is claimed at any base fee, so that the relayer does not lose its payment. While the
relayer cannot read the claim base fee, it claims only such requests.

The relayer prices the gas of a request's claim at the claim base fee, so a request's relay tip pays for its claim at
that price: `CLAIM_GAS_ALLOWANCE`, and `LATENCY_TIP_GAS_ALLOWANCE` more with a latency tip. The rest of the tip is the
relayer's profit, and the relayer requires at least `MIN_RELAY_PROFIT` of it. A wallet can read the same price with
`claimBaseFee`. All three are in `@aztec-relay/relay-lib`.

`L1_RPC_URL` must serve `eth_feeHistory` as far back as 7 × 1,024 blocks, in calls of 1,024 blocks.
Without it, the relayer runs no request.

## Refunds

The relayer keeps every request it sees in `RELAYER_STATE_PATH` until it is claimed or refunded, or until a week after
its last deadline. Once a request can be refunded, the relayer refunds it for its relay tip, under the same gas price
rule and minimum profit as a claim.

## Sanctions screening

Just before the relayer sends a request's L1 transaction, it simulates it and checks the request's target, every
contract that emits a log, and both sides of each ERC-20 or ETH transfer. It drops the request if OFAC lists one of
them or Predicate declines one. A target that acts differently once its transaction lands can still pay a listed
address. Claims, refunds and recipients on other chains are not screened.

- OFAC: on unless `OFAC_SCREENING=false`. When on, the relayer exits at startup if it cannot download the list. It
  downloads it again every 24 hours and keeps the last one when that fails.
- Predicate: on when `PREDICATE_API_KEY` is set. While Predicate does not answer, requests wait.
- With either check on, `L1_RPC_URL` must support `eth_simulateV1`. The relayer checks it at startup.

## Oxide withdrawals

With `OXIDE_ENCLAVE_URL` and `OXIDE_WITHDRAWER` set, the relayer runs requests that call `withdraw` on that
`OxideWithdrawer`. After the proof, it gets the withdrawal's finalization signature from the enclave and adds it to the
call. The `TeeRegistry` of the request's portal must have the enclave registered. While the enclave does not answer,
these requests wait and the others run. Setting only one of the two is an error.

## Latency tips

A relay request can carry a latency tip, which the vault pays to the first prover of its checkpoint if the proof lands by
`latencyDeadline`. The tip comes with the request's claim or refund. With a prover node, the relayer starts a partial
epoch proof once the tips it covers pay for its gas and `PROVING_COST_PER_CHECKPOINT`. It skips a tip with less than
`PROVING_SECONDS` to its deadline, or one that does not pay for a refund and `MIN_RELAY_PROFIT`. It runs one proof at a
time, at most one per `PROVING_SECONDS`. A latency tip that it earned adds to the relay tip that pays for a refund. It
runs such a request itself only if the payment without the tip covers the run's cost, less the refund that the run
saves.

Set on the prover node:

- `PROVER_ID`: the relayer's L1 address.
- `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`: the vault's `TIMESTAMPER`, which records when a proof lands. A proof
  sent straight to the Rollup earns a tip only if a later proof of its epoch goes through the `TIMESTAMPER` by the
  tip's deadline, before the request's claim or refund.
- `PROVER_NODE_DISABLE_FULL_EPOCH_PROVING`, optional: the node proves only what the relayer asks for.
