# Relay v2: deploy and migration runbook

Relay v2 adds contracts and a relayer mode. It changes nothing of v1, so v1 keeps running while v2 starts. This runbook gives the order of the steps and the checks. It does not deploy anything by itself: `yarn-project/scripts/deploy-contracts.mjs` and `scripts/deploy-testnet.sh` deploy v1 only.

## Contents

- [1. Before the go](#1-before-the-go)
- [2. Order of the deploys](#2-order-of-the-deploys)
- [3. The v2 relayer](#3-the-v2-relayer)
- [4. Apps](#4-apps)
- [5. Migration of funds](#5-migration-of-funds)
- [6. Monitoring](#6-monitoring)
- [7. Rollback](#7-rollback)
- [8. Costs](#8-costs)

## 1. Before the go

- The branch passes `./l1-contracts/bootstrap.sh test`, `./noir-projects/bootstrap.sh test` and `./bootstrap.sh e2e src/relay_v2.test.ts`.
- A review of `l1-contracts/src/v2` is done, or the owner accepts the risk without it.
- Choose the constructor values: `MIN_ROOT_AGE` of the executor (pq-relay: 1 day + 1 hour), `SETTLE_WINDOW` of the vault (1 day; it must be at most `MIN_ROOT_AGE`), and `SETTLE_FEE_BPS` (200, at most 1,000).
- The v2 relayer uses its own L1 key, not the key of a v1 relayer, so that the two relayers never share a nonce.

## 2. Order of the deploys

`RelayVaultV2` takes the ledger address, and `RelayLedgerV2` takes the vault address in its immutables. So predict the vault address first, as `yarn-project/end-to-end/src/test_utils/relay_v2_setup.ts` does:

1. L1: deploy `RelayExecutorV2(rollup, minRootAge)`.
2. Predict the vault address from the deployer's next nonce. Do not send another transaction from the deployer key until step 4 is done.
3. Aztec: deploy `RelayLedgerV2` with `immutablesHash` set to the predicted vault address as a field.
4. L1: deploy `RelayVaultV2(executor, ledger, settleWindow, settleFeeBps)`. Check that its address is the predicted one.
5. Optional: `prime(relayer, 0, 1024)` on the executor for the relayer's account. Without it, each of the first 1,024 batches of a payee writes a new slot instead of a nonzero one, which costs about the same in total, spread over the first batches.

Check: `RelayVaultV2.EXECUTOR()`, `LEDGER()`, `SETTLE_WINDOW()` and `SETTLE_FEE_BPS()` hold the chosen values, and `RelayExecutorV2.MIN_ROOT_AGE() >= SETTLE_WINDOW()`.

## 3. The v2 relayer

Start the relayer with `RELAY_V2=true`, `RELAY_VAULT` set to the v2 vault and `RELAY_LEDGER` set to the v2 ledger. `RELAYER_WITHDRAW_TO` and `RELAYER_MIN_WITHDRAWAL` are optional; without `RELAYER_WITHDRAW_TO` the balance stays in the vault until a manual `withdraw(amount, to)` from the relayer's account. See [yarn-project/relayer/README.md](../../yarn-project/relayer/README.md).

Check: one request runs (`BatchExecuted` with the relayer as payee), is settled after its epoch is proven (`Settled`, and `isSpent(seq)` is true), and the relayer's balance is withdrawn.

## 4. Apps

An app needs no code change: the private interface of `RelayLedgerV2` is the same as `RelayLedger`. An app whose ledger address is fixed at deployment deploys again with the v2 ledger address. Fund it with `RelayVaultV2.deposit(app, amount)`, then `credit` on Aztec. [ZKMONEY_RELAY_V2.md](ZKMONEY_RELAY_V2.md) is the note for zk.money.

## 5. Migration of funds

The v1 ledger has no withdrawal. An app's balance leaves it only as a relay payment. So new deposits and top-ups go to v2, and v1 keeps running for its existing balances: the v1 relayer claims its requests until none is open. v1 remainders go back to the v1 ledger with `pushRemainder`, as before.

## 6. Monitoring

- Settles: `Settled` events of `RelayVaultV2`, and the relayer's balance (`balances(relayer)`).
- Refunds: `Refunded` events mean that a request was not settled in its window.
- Ring: a `RingFull` revert means that the payee ran all ring slots inside `MIN_ROOT_AGE`. Then `grow(size)` from the payee's account (up to 65,536 slots). With 1,024 slots and `MIN_ROOT_AGE` of 25 hours a payee can run about 980 batches a day.
- Relayer state: `RELAYER_STATE_PATH` holds the executed requests that are not settled. It must survive restarts.

## 7. Rollback

1. Stop the v2 relayer.
2. Point deposits and top-ups back to v1.
3. Open v2 requests: a relayer can still settle them while their settle window is open. After the window, anyone refunds them to their apps with `RelayVaultV2.refund`, then `pushRemainder` and `credit` on Aztec.
4. App balances on the v2 ledger leave only as relay payments: keep a v2 relayer for them, or let them drain.

## 8. Costs

One-time L1 gas, measured in pq-relay on a Sepolia fork (`anvil --hardfork amsterdam`, solc 0.8.33, `via_ir`, 2,000 optimizer runs): `RelayExecutorV2` 14,178,178 and `RelayVaultV2` 15,388,997. This repository compiles with solc 0.8.30 and 100 optimizer runs, so its bytecode and deploy gas differ. The optional prefill costs about 113M gas a ring. Running costs: one new bitmap word in the vault each 128 requests (about 98k state gas on amsterdam), and the relayer's gas. [gas.md](gas.md) has the gas a request.
