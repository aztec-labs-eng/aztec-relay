# Relay v2 settlement: settle by epoch, withdraw any time, one bitmap by sequence number

Status: approved in pq-relay on 11 December 2026 (settle window 1 day, settler fee 2%, refunds recorded by an event). It replaces the per-request claim of v1. The bitmap has 2 bits a request (settled or refunded), and a payee can make its batches settle only through itself (section 2). [RELAY_V2.md](RELAY_V2.md) describes the other parts of relay v2.

## 1. Summary

- **Settle.** After Aztec proves an epoch, anyone can settle the executed requests of that epoch. One transaction can settle the requests of all operators, from many batches, in one or more epochs. It has one Outbox multiproof for each epoch and one receipt multiproof for each batch. The vault adds each request's payment to its operator's balance and each request's remainder to its app's remainder. The settler gets a small part of each relay tip.
- **Withdraw.** An operator withdraws any amount of its balance, at any time, to any address. A balance does not expire.
- **Sequence numbers.** A fork of RelayLedger gives each request a sequential number and puts it in the request's L2-to-L1 message. The vault keeps one global bitmap that the sequence number indexes. One bit records that a request is settled or refunded. The per-epoch `spent` and `refunded` bitmaps are removed.
- **Refund.** After the request's last deadline plus the settlement window, if the request is not settled. The bit makes settle and refund exclusive.
- **Kept.** The per-operator root ring, the payment rule (status 1 is paid, status 0 and 2 are refunded), the compact form.

## 2. Settle

`settle(apps, groups)` is permissionless. A group is one proven epoch: `{epoch, numCheckpoints, batches, outboxNodes, outboxOrder}`.

- `batches` is a list of batch records. Each record has a header (operator address 20 bytes, ring position 2, receipt tree depth 1, executedAt 8, item count 2, receipt node count 1) and then its items and receipt multiproof nodes. A batch can have items of more than one app.
- An item is 81 bytes: request id 32, app index 1, owed 12, remainder 12, tip 12, status 1, receipt index 2, Outbox leaf id 4, sequence number 5. The tip is the relay tip plus the latency tip that the executor paid.
- For each batch the vault rebuilds the receipt root from the items and the nodes. It compares `(root, executedAt)` with the executor's ring slot of that operator and position. The leaf includes the tip, so the settler cannot change the tip and so cannot change its own part.
- For each epoch the vault rebuilds the Outbox root from the message hashes of all items in the group and compares it with `Outbox.getRootData(epoch, numCheckpoints)`. The message content is `sha256(requestId, sequenceNumber)`, so the proof also binds each sequence number to its request.
- Only status 1 is paid. An item with status 0 or 2 makes the settle revert (it is refunded).
- Settle is allowed only while `now <= executedAt + SETTLE_WINDOW` for each batch. `SETTLE_WINDOW` is 1 day.
- For each item: `balance[operator] += owed - fee`, `balance[settler] += fee`, `remainder[app] += remainder`, and the item's bit is set. If the bit is already set, the settle skips the item and pays nothing for it.
- `fee = tip * SETTLE_FEE_BPS / 10000`, where the tip is the relay tip plus the paid latency tip. **Default: 200 (2%).** It is a constructor value with a limit of 1,000 (10%). If the tips are small, the fee does not pay for the gas, so in practice each operator settles its own requests and gets the fee back. The fee is there so that anyone has a reason to settle an operator's requests if the operator does not.

Settle only by the payee. A payee can call `settleOnlyBySelf()` on the executor once. Then a flag in each of its ring commits makes the vault accept a settle of its batches only from the payee itself. A payee whose requests carry user funds as their relay tip (for example a withdrawal router) uses it, so that a third-party settler's fee does not come out of those funds.

Ring rule. The executor refuses to write a ring slot whose root is younger than `MIN_ROOT_AGE = SETTLE_WINDOW + 1 hour`. So a root stays in the ring for all of its settlement window. With 1,024 slots an operator can run about 980 batches a day. An operator that runs more calls `grow(size)` (up to 65,536 slots). Then the next batches go into the new slots first.

## 3. Withdraw

`withdraw(amount, to)` takes `amount` from `balance[msg.sender]` and sends it to `to`. A balance does not expire. A payee that is a contract forwards the call for its operator.

## 4. Sequence numbers (RelayLedgerV2)

- The fork keeps the private part of `request_relay` as it is: it computes the request id, pushes it as a nullifier (so each id occurs once) and returns it. Apps that use the id see no change.
- The private part does not send the L2-to-L1 message. It gives the request id to the public debit, `_request_relay(app, max_cost, request_id)`. The public debit reads and increments a public counter `next_seq`, sends the message with content `sha256(request_id, seq)` to the vault, and emits `seq` in `RelayRequested`.
- The executor does not need the sequence number. The settler and the refunder give it with the Outbox proof. An L2 reorg before the epoch is proven can change a sequence number, but the proven Outbox root decides it. So a reorg cannot cause a wrong settle.
- Refund: `refund(request, seq, epoch, numCheckpoints, leafIndex, path)` checks the message, then `now > lastDeadline + SETTLE_WINDOW` and that the bit is not set. It marks the request refunded and emits `Refunded(requestId, seq, amount)`. The bitmap holds 2 bits a request (settled or refunded, 128 requests a word), so a contract can check on L1 (`isRefunded`) that a request was refunded.
- Exact exclusion. The executor runs a request only if `now <= deadline`, so `executedAt <= lastDeadline`. Settle closes at `executedAt + SETTLE_WINDOW` and refund opens after `lastDeadline + SETTLE_WINDOW`. The two windows do not overlap, and the shared bit stops a second settle or a second refund.

Aztec cost and contention. Each request adds one public read and one public write of the counter and one sha256 of 64 bytes in the AVM. With the 6.0.0 constants: SLOAD 1,290 + SSTORE 33,140 + 2 sha256 compressions 24,576 = about 59,000 L2 gas and 64 DA gas for each request. The L2-to-L1 message only moves from private to public (5,200 L2 gas before and after). Contention: there is none for users. The counter is not read in private, so no tx fails because another tx changed it. The AVM runs public calls one after the other, and the counter only fixes the order of the sequence numbers in a block.

Deploy effect. `RelayLedgerV2` has a new address, so the apps that use v2 deploy again with the new ledger address, and their balances start empty.

## 5. Latency tips

The executor pays `latencyTip` only if `executedAt <= latencyDeadline`. It adds the tip to `owed` or, if the deadline passed, to `remainder`. The leaf commits the result, so settle needs no new field. The compact form does not take latency tips.

## 6. Gas

[gas.md](gas.md) has the measured gas of execute, settle and withdraw.

## 7. Decisions

1. Settle window: 1 day from each batch's executedAt.
2. Settler fee: 2% of the tip (relay tip and paid latency tip), one constructor value, at most 10%.
3. Refunds: an event only. The global bit records settled and refunded requests.
4. A proof that comes later than the settlement window means that the operator is not paid and the request is refunded. Aztec proves an epoch in about one or two epochs, so 1 day gives a large margin.
