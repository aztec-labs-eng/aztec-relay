# zk.money on relay v2: integration note

This note tells the zk.money team what changes when its relayed L1 calls (for example Oxide withdrawals through `RelayWithdrawalAdapter`) go through relay v2 instead of the v1 vault. It describes only the interfaces that zk.money touches.

## What does not change

- **The app contract.** `RelaySponsor` needs no code change. It calls the ledger's `request_relay_<N>_fields(params, args)`, and these functions have the same names, the same `RelayParams` and the same return value (the request id) in the v2 ledger.
- **The request.** The fields of a request, its id (`sha256` of the request) and the per-size argument packing are the same.
- **Preconditions.** A request with a precondition message works as today: the executor appends the Outbox witness of the precondition message (`epoch, numCheckpointsInEpoch, leafIndex, argsLength + 128, path.length, path`) to the call's arguments. `RelayWithdrawalAdapter.withdraw4/32/128` works unchanged. `l1-contracts/test/v2/ZkMoneyDropIn.t.sol` runs it against an Oxide-style portal: the withdrawal pays its recipient, a wrong witness makes the call fail, and a call that fails is not paid and is refunded.
- **Deposits and refunds of unused gas.** The vault sends credits to the ledger as today (`deposit`, `pushRemainder`, then `credit` on Aztec).

## What changes

1. **A new ledger address.** Relay v2 uses `RelayLedgerV2`, which has the same private interface as `RelayLedger`. Its public part gives each request a sequence number and puts it in the request's L2-to-L1 message. Its `RelayRequested` event now holds `(request_id, seq)`.
2. **A new RelaySponsor instance.** `Config.ledger` is fixed at deployment, so deploy a new `RelaySponsor` with the v2 ledger's address. The admin, the allowance, the refill period, the gas limits per `(target, selector)` and the tip caps can stay as they are. Fund the new instance through the v2 vault's `deposit(app, amount)`.
3. **New L1 addresses.** Point your configuration at the v2 vault and executor instead of the v1 ones. The adapter's address stays.
4. **Latency tips.** In v1 a latency tip pays the prover of the request's checkpoint. In v2 the executor pays a request's latency tip when it runs the call at or before `latencyDeadline`. Otherwise the latency tip goes back to the app's balance with the unused gas. There is no separate latency-tip claim.
5. **Refunds take the sequence number.** If no relayer runs and settles a request, anyone can refund it after its last deadline plus the settlement window (1 day): `refund(request, seq, epoch, numCheckpoints, leafIndex, path)`, where `seq` comes from the `RelayRequested` event of the request's tx, and the witness is that of the request's L2-to-L1 message. Then `pushRemainder(app)` and `credit` on Aztec return the funds to the app's balance.
6. **Message content.** The content of a request's L2-to-L1 message is now `sha256(request_id, seq)` (reduced to a field), not the request id. Only tools that look up a request's message in the Outbox (for example a refund script) need this.
7. **Deadlines.** The ledger still refuses a deadline more than one day ahead.

## Relayer fees

A relayer is paid for a request only if its L1 call succeeded. A call that reverts (for example a withdrawal whose witness the portal rejects) is not paid, and the request is refunded in full. A relayer runs a request only after it simulates it, so it does not run calls that it expects to revert. Whoever settles a request on L1 gets 2% of its tips (relay tip and paid latency tip); in practice the relayer settles its own requests. Set your tip caps with this in mind; the relay tip still pays the relayer's L1 cost.

## Checklist

- [ ] Deploy a `RelaySponsor` with `Config.ledger` = the v2 ledger.
- [ ] Deposit its starting balance in the v2 vault and credit it on Aztec.
- [ ] Set the gas limit of each adapter function and the tip caps (they take effect after one hour).
- [ ] Switch the client and the e2e configuration to the new ledger, sponsor, vault and executor addresses.
- [ ] If a tool refunds requests, read `seq` from the `RelayRequested` event and pass it to `refund`.
