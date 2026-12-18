# Spec

An app on Aztec pays a relayer to run a call on L1, so that its users never pay L1 gas from an address that
identifies them. The app funds relays on L1, and the relayer is paid on L1, in AZTEC. L2 only keeps the books.

## Contracts

| Contract | Layer | Role |
| --- | --- | --- |
| `RelayVault` | L1 | Holds the AZTEC that each app deposits. Pays claims, latency tips and refunds. |
| `RelayLedger` | L2 | Keeps each app's balance. Sends each request to the vault as an L2-to-L1 message. |
| `ProofTimestamper` | L1 | Holds no funds. Passes each epoch proof on to the Rollup, and records when the proof landed. |
| `RelayExecutor` | L1 | Holds no funds. Runs each call, measures the gas that it used and prices it in AZTEC. Records the payment and the relayer as the request's receipt, in one slot, and never runs a request that has one. |

## Request

A request names one L1 call and caps what the app pays for it.

| Field | Meaning |
| --- | --- |
| `app` | The L2 contract that pays. The ledger sets it to its caller. |
| `target` | The L1 contract to call. |
| `selector` | The function of `target` to call. An app that allows only some L1 functions checks `target` and `selector`. |
| `argsHash` | The `sha256ToField` hash of the arguments that the app fixes, after the selector. |
| `hasPrecondition` | Whether the call consumes a [precondition message](#preconditions). |
| `gasLimit` | The gas limit of the call. |
| `maxAztecPerGas` | The most AZTEC that the app pays per unit of gas, base fee and priority fee together. |
| `maxPriorityAztecPerGas` | The most AZTEC that the app pays per unit of gas on top of the base fee. |
| `relayTip` | The AZTEC that the relayer gets on top of the gas payment. |
| `deadline` | The L1 timestamp after which the call cannot run. Can be at most a day in the future. |
| `latencyTip` | The AZTEC that the first prover of the request's checkpoint gets. Zero offers none. See [Latency tips](#latency-tips). |
| `latencyDeadline` | The L1 timestamp by which that proof must land. |
| `salt` | Tells apart two requests that are otherwise equal. |

The request id is `sha256ToField(abi.encode(request))`, with the fields in this order. The ledger nullifies the id,
so it rejects a request that repeats. A request costs at most `gasLimit * maxAztecPerGas + relayTip + latencyTip`.

## Terminology

| Term | Meaning |
| --- | --- |
| Credit message | The L1-to-L2 message with which the vault sends an app's deposit or remainder to the ledger. The ledger consumes it to add the amount to the app's balance. |
| Request message | The L2-to-L1 message with which the ledger sends a request id to the vault. The vault consumes it to pay the relayer and any latency tip, or to refund the request. |
| Precondition message | An L2-to-L1 message that the call itself consumes, as an exit does. The call cannot succeed until a proof puts it in the Outbox. |
| Receipt | The relayer that ran a request and its gas payment in AZTEC. A later `claim` pays against it, and it prevents re-execution. It is not a message. |

## Flow

![The relay flow across L1 and L2](./docs/relay-flow.svg)

The numbers are the steps below. The vault, the ledger and the executor are outlined in blue. The `ProofTimestamper`
is not in the figure. The dashed edge is the payment to the relayer.

1. **Deposit.** Anyone calls `deposit` on the vault for an app. The vault takes the AZTEC and sends a credit message
   to the ledger through the Inbox. Anyone can then call `credit` on the ledger, which consumes the message and
   adds the amount to the app's balance.
2. **Request.** The app calls `request_relay_<n>_fields` on the ledger. The ledger has one such function per size of the
   arguments, from 16 to 2,048 fields of 31 bytes, and the app calls the smallest that holds them. The ledger
   debits the app by the most that the request can cost, and sends the request id to the vault as the request
   message. It emits only a marker event. The fields and the arguments travel in the L2 tx, as inputs that the
   ledger's public call never reads. They never reach blobs, so they cost no DA gas. A relayer fetches them from a
   node before the tx is finalized. The ledger does not check `argsHash` against the arguments. The relayer does,
   and skips a request that does not match.
3. **Execute.** A relayer calls `execute` on the executor with one request. The executor checks the deadline and
   `argsHash`, calls `selector` on the target with the arguments and `gasLimit`, and measures the gas that the call
   used. A failed call reverts, so it is never paid. The executor records the [receipt](#receipts) under the request
   id, and rejects a request that already has one.
4. **Claim.** A proof puts the request message in the Outbox. The relayer then calls `claim` on the vault with a
   batch of requests. For each, the vault consumes the message and checks that the request's receipt names the caller.
   It pays the relayer in one transfer. It adds each app's change to the app's remainder, a balance that the vault
   keeps for the app.
5. **Refund.** If nobody claims a request, anyone can call `refund` on the vault after its last deadline, the later
   of `deadline` and `latencyDeadline`, plus a claim window of one day. The vault consumes the message, pays a latency
   tip that a prover earned, and adds the rest of the request's maximum cost to the app's remainder. The window must
   be long enough for a proof to cover the request, so that a relayer that executes just before the deadline can
   still claim.
6. **Remainder.** Anyone can call `pushRemainder`, which sends an app's remainder to the ledger as another credit
   message. The app cannot withdraw on L1, because L1 cannot tell who controls an L2 app. The ledger has no
   withdrawal either, so an app's balance can only pay for relay requests.

The vault keeps each app's remainder, and nothing per request.

## Preconditions

An app can name a precondition message next to a request. It is usually of the same L2 tx, which then sends two
L2-to-L1 messages: that one, which the call needs in the Outbox to succeed, and the request message, which the
vault needs to pay the relayer. The relayer waits for the proof. The executor then appends the message's witness as
the call's last four arguments, `(uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, bytes32[] path)`,
so the arguments before them must be static. Any other call runs once the request is in a proposed block. No
contract checks when a call runs.

### Oxide withdrawals

An Oxide withdrawal needs a signature from Oxide's enclave. Such a request targets
`OxideWithdrawer`. The relayer gets the signature from the enclave and appends it to `path`, which the executor does
not check. `OxideWithdrawer` reads the witness from its own calldata, so its arguments can be dynamic, and calls the
Oxide portal named in them.

## Latency tips

A call with a precondition message waits for the proof of its epoch. An app that wants the proof sooner sets
`latencyTip` and `latencyDeadline`. The first prover of the request's checkpoint gets `latencyTip` if the epoch's first
recorded proof that covers the checkpoint landed by `latencyDeadline`. The Rollup does not record when a proof lands, so
the prover node sends its proof through the `ProofTimestamper`, which does. It writes one slot per proof that moves the
proven tip, in a list per epoch: when the proof landed, and its first and last checkpoints. The vault finds the
request's checkpoint and that proof from the list, without the Rollup, which forgets old checkpoints. A proof sent
straight to the Rollup has no record, so it earns the tip only through a later recorded proof of the same epoch. The
vault settles the tip in the request's claim or refund: it pays the prover, or adds the tip to the app's remainder.

A relayer with a prover node starts a partial epoch proof when the latency tips it covers pay for it.

## Receipts

A call can run before a proof puts its request message in the Outbox, so the vault pays the relayer later, in a claim
against a receipt. The relayer claims later even when the message is already in the Outbox, so that it can claim in
batches when L1 gas is cheap. A receipt names the one relayer that can claim the request, and its gas payment. A
receipt also prevents re-execution: the executor rejects a request that has one. Otherwise a second relayer could run
the call again and take the payment, and the relayer whose run is not paid would lose its gas.

If the request's block is dropped or pruned, the request message never reaches the Outbox, and the relayer is paid
only if the app sends the same request again. This risk is accepted. Once sequencers relay, the proposer and the
relayer are likely to be the same entity, and the risk will goes away.

## Payment

```
gasUsed    = min(measuredGas, request.gasLimit)
gasPayment = min(ceil(gasUsed * gasPrice * 1e12 / ethPerFeeAsset),
                 ceil(gasUsed * baseFee * 1e12 / ethPerFeeAsset) + gasUsed * request.maxPriorityAztecPerGas,
                 gasUsed * request.maxAztecPerGas)
payment    = gasPayment + request.relayTip
change     = request.gasLimit * request.maxAztecPerGas - gasPayment
```

The relayer gets `payment`, and the app's remainder gets `change`. A [latency tip](#latency-tips) goes to the first
prover of the request's checkpoint if its proof landed by `latencyDeadline`, and to the app's remainder otherwise.
When the relayer is that prover, the vault adds the tip to `payment`.

`gasPrice` is what the relayer's transaction pays per unit of gas, in wei: the block's base fee, `baseFee`, plus
the transaction's priority fee. So the app pays the priority fee that the relayer pays, up to
`maxPriorityAztecPerGas`. An app therefore does not overpay when an honest relayer sets a reasonable priority fee
instead of the app's max. `ethPerFeeAsset` is the rollup's `getEthPerFeeAsset`: the price of one AZTEC in ETH, times
1e12. The executor reads all three when the call runs, so execution fixes the payment in AZTEC.

`measuredGas` is the gas that the executor measures around its call to the target. It includes the `CALL` opcode's
own cost, so it can exceed `request.gasLimit`. It covers nothing else, so the relay tip has to cover the rest: the
call's unused `gasLimit`, the executor's overhead and the claim. So an app needs to set tight `gasLimit` if it doesn't
want to overpay on the relayer tip.

## Relayer

A relayer rebuilds each request from its tx, and trusts it only if the tx sent its request message.

It simulates each call first. A call can still pass in simulation and revert on L1: a malicious app can build one
that does, and another relayer can run the request first. The reverted transaction costs the relayer gas. A relayer
avoids that by sending through Flashbots Protect endpoint that drops reverting transactions.

A relayer runs a request only while `maxAztecPerGas` covers the max fee per gas of its transaction and
`maxPriorityAztecPerGas` covers its priority fee. The max fee leaves room for the base fee to rise before the
transaction lands, so a request whose cap is close to the current gas price waits.

A relayer sends no transaction above 2^24 gas, so that `gasleft()` sees all the gas a call spends (EIP-8037). A
request whose `gasLimit` does not fit in such a transaction is never relayed.

There will be multiple relayers in competition with each other. Hence we do not need to worry about relaying liveness, and a relayer can treat each relay request it has not run as an ephemeral piece of data. Once it runs a request, only it can claim the payment, so it keeps the request until the claim.

## Possible future redesign

### Dropping the `ProofTimestamper`

The `ProofTimestamper` exists because the prover node sends the proof in its own transaction, so a later claim's time
does not show when the proof landed. Instead, one transaction could:

1. submit the proof to the Rollup,
2. run the requests whose precondition messages the proof puts in the Outbox,
3. claim each request's payment and latency tip.

The vault could then check the latency deadline against `block.timestamp`. We could drop the `ProofTimestamper`, and the
codebase would be much simpler. The design has to handle requests that revert, and front-running: someone could take the
proof from the mempool and submit it first.

### Batching executions

A relayer runs each request in its own transaction. Batching several would save gas, about 70k per exit in a batch of
five in a prototype. But for the best UX, each request should run as soon as possible after it is published on L2, so a
batch could only hold requests from a very small window. That would take a huge number of users to be worthwhile. Exits
wait for a proof, which can make several ready at once, but with few users that is rare. Claims are batched, because no
user waits for them.

Batching is also hard to build. A request that reverts must not revert the whole batch, and even if the batch survives,
the gas of that request is unpaid, which makes the rest of the batch less profitable. It makes sense to solve this only
once we figure out how to integrate the relayer into the Aztec node.
[PR 14](https://github.com/aztec-labs-eng/aztec-relay/pull/14) is a prototype of batching, in which a call that fails
does not revert the batch.

### Settling requests in their receipts

A claim usually creates a storage slot, because the Outbox records that the request message is consumed. The vault could
instead only check the message, and mark the request as settled in its receipt, which is an existing slot. In a
prototype that saved about 23k gas per sweep, so we do not do it yet. It might be worth adding when we redeploy for
Glamsterdam, which makes a new slot cost about 98k gas instead of 20k (EIP-8037). It then saved about 98k per sweep.

### Recording the prover in the `ProofTimestamper`

To find who earned a latency tip, the vault calls the Rollup's `getFirstProvenBy`, which reads one storage slot per
checkpoint, from the request's checkpoint to the end of the proof. The `ProofTimestamper` could instead store the
prover's address in the proof's record, which still fits in one slot. In a prototype that saved 11k to 82k gas per
latency tip, the most for a request early in a 32-checkpoint proof.

As far as I'm aware future of latency tips is uncertain so this has not been done yet.
