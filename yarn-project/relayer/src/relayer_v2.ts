import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec-labs/aztec.js/events';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { L2BlockId } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { RelayExecutorV2Abi, RelayVaultV2Abi } from '@aztec-relay/l1-contracts';
import { RelayLedgerV2Contract } from '@aztec-relay/noir-contracts.js/RelayLedgerV2';
import {
  type MessageDomain,
  type OutboxWitness,
  type RelayRequest,
  type RelayRequestParams,
  type V2Outcome,
  type V2SettleItem,
  computeRequestId,
  decodeRelayRequests,
  decodeV2Outcomes,
  feeAssetToEth,
  lastDeadline,
  toOutboxWitness,
  toRelayCall,
  toRelayRequest,
  v2RequestMessageLeaf,
  v2SettleArgs,
} from '@aztec-relay/relay-lib';

import {
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  type Transport,
  encodeFunctionData,
  isAddressEqual,
  numberToHex,
  parseAbi,
  parseEventLogs,
} from 'viem';

import { type ExecutedV2Record, loadExecutedV2, saveExecutedV2 } from './store_v2.js';
import type { L1Tx, Submitter } from './submitter.js';

export interface RelayerV2Config {
  node: AztecNode;
  l1: PublicClient<Transport, Chain>;
  submitter: Submitter;
  ledger: AztecAddress;
  vault: Address;
  statePath: string;
  withdrawTo?: Address;
  minWithdrawal?: bigint;
  maxBatchSize?: number;
  pollIntervalMs?: number;
}

interface TrackedRequest {
  id: Hex;
  request: RelayRequest;
  params: RelayRequestParams;
  seq: bigint;
  txHash: TxHash;
  blockNumber: number;
}

interface Quote {
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  baseFee: bigint;
  ethPerFeeAsset: bigint;
}

const ROLLUP_ABI = parseAbi(['function getEthPerFeeAsset() view returns (uint256)']);
const OUTBOX_ABI = parseAbi(['function getRootData(uint256 epoch, uint256 numCheckpoints) view returns (bytes32)']);
const DEBIT_FIELDS = 3;
const GAS_LIMIT_BUFFER_PERCENT = 120n;
const MAX_TX_GAS = 2n ** 24n;
const SIMULATED_SENDER_BALANCE = 2n ** 128n;
const DEFAULT_MAX_BATCH_SIZE = 32;
const SETTLE_GAS_PER_REQUEST = 40_000n;
const MAX_SETTLE_PER_TX = 200;

export class RelayerV2 {
  private readonly log = createLogger('aztec-relay:relayer-v2');
  private readonly pending = new Map<Hex, TrackedRequest>();
  private readonly executed = new Map<Hex, ExecutedV2Record>();
  private readonly loop: RunningPromise;
  private readonly inFlight: Promise<unknown>[] = [];
  private scanned?: L2BlockId;
  private l1Context?: {
    executor: Address;
    rollup: Address;
    outbox: Address;
    settleWindow: bigint;
    domain: MessageDomain;
    debitSelector: FunctionSelector;
  };

  constructor(private readonly config: RelayerV2Config) {
    for (const record of loadExecutedV2(config.statePath)) {
      this.executed.set(record.id, record);
    }
    this.loop = new RunningPromise(() => this.runOnce(), this.log, config.pollIntervalMs ?? 1000);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    this.config.submitter.stop();
    return this.loop.stop();
  }

  async runOnce(): Promise<void> {
    await this.#sync();
    await this.#resolve();
    try {
      await this.#settle().catch(err => this.log.warn(`Cannot settle now: ${String(err)}`));
      await this.#withdraw().catch(err => this.log.warn(`Cannot withdraw now: ${String(err)}`));
      await this.#execute();
    } finally {
      await Promise.all(this.inFlight.splice(0));
    }
  }

  get payee(): Address {
    return this.config.submitter.address;
  }

  async #context() {
    if (!this.l1Context) {
      const { l1, vault, ledger } = this.config;
      const [executor, rollup, outbox, rollupVersion, settleWindow] = await Promise.all([
        l1.readContract({ address: vault, abi: RelayVaultV2Abi, functionName: 'EXECUTOR' }),
        l1.readContract({ address: vault, abi: RelayVaultV2Abi, functionName: 'ROLLUP' }),
        l1.readContract({ address: vault, abi: RelayVaultV2Abi, functionName: 'OUTBOX' }),
        l1.readContract({ address: vault, abi: RelayVaultV2Abi, functionName: 'VERSION' }),
        l1.readContract({ address: vault, abi: RelayVaultV2Abi, functionName: 'SETTLE_WINDOW' }),
      ]);
      const debit = RelayLedgerV2Contract.artifact.nonDispatchPublicFunctions.find(fn => fn.name === '_request_relay')!;
      this.l1Context = {
        executor,
        rollup,
        outbox,
        settleWindow,
        domain: { ledger, vault, rollupVersion, chainId: BigInt(l1.chain.id) },
        debitSelector: await FunctionSelector.fromNameAndParameters(debit.name, debit.parameters),
      };
    }
    return this.l1Context;
  }

  async #sync(): Promise<void> {
    const { node, ledger } = this.config;
    const { proposed, proven } = await node.getChainTips();
    this.scanned ??= proven.block;
    if (this.scanned.number > proven.block.number) {
      const block = await node.getBlockData(this.scanned.number);
      if (block?.blockHash.toString() !== this.scanned.hash) {
        this.log.warn(`Block ${this.scanned.number} was replaced, so the scan restarts from the proven tip`);
        for (const { id, blockNumber } of [...this.pending.values()]) {
          if (blockNumber > proven.block.number) {
            this.pending.delete(id);
          }
        }
        this.scanned = proven.block;
      }
    }
    if (proposed.number <= this.scanned.number) {
      return;
    }
    let afterEvent: EventCursor | undefined;
    const seqs = new Map<string, Map<Hex, bigint>>();
    do {
      const { events, nextCursor } = await getPublicEvents<{ request_id: bigint; seq: bigint }>(
        node,
        RelayLedgerV2Contract.events.RelayRequested,
        {
          contractAddress: ledger,
          fromBlock: BlockNumber(this.scanned.number + 1),
          toBlock: BlockNumber(proposed.number + 1),
          afterEvent,
        },
      );
      for (const { event, metadata } of events) {
        if (!metadata.txHash) {
          continue;
        }
        const key = metadata.txHash.toString();
        const ids = seqs.get(key) ?? new Map<Hex, bigint>();
        ids.set(numberToHex(event.request_id, { size: 32 }), event.seq);
        seqs.set(key, ids);
      }
      afterEvent = nextCursor;
    } while (afterEvent);
    for (const [txHash, ids] of seqs) {
      await this.#track(TxHash.fromString(txHash), ids);
    }
    this.scanned = proposed;
  }

  async #track(txHash: TxHash, seqs: Map<Hex, bigint>): Promise<void> {
    const { node, ledger } = this.config;
    const { domain, debitSelector } = await this.#context();
    const [tx, effect] = await Promise.all([node.getTxByHash(txHash), node.getTxEffect(txHash)]);
    if (!tx || !effect) {
      this.log.warn(`The node no longer holds tx ${txHash.toString()}, so its relay requests are lost`);
      return;
    }
    for (const { app, params } of decodeRelayRequests(tx, ledger, debitSelector, DEBIT_FIELDS)) {
      const request = toRelayRequest(app, params);
      const id = computeRequestId(request);
      const seq = seqs.get(id);
      if (seq === undefined) {
        this.log.warn(`Tx ${txHash.toString()} carries relay request ${id} without its sequence number`);
        continue;
      }
      const leaf = v2RequestMessageLeaf(id, seq, domain);
      if (!effect.data.l2ToL1Msgs.some(message => message.equals(leaf))) {
        this.log.warn(`Tx ${txHash.toString()} carries a relay payload without its request message`);
        continue;
      }
      const executed = this.executed.get(id);
      if (executed && executed.l2TxHash !== txHash.toString()) {
        executed.l2TxHash = txHash.toString();
        this.#save();
      }
      this.pending.set(id, { id, request, params, seq, txHash, blockNumber: effect.l2BlockNumber });
      this.log.info(`Discovered relay request ${id} with sequence number ${seq}`);
    }
  }

  async #execute(): Promise<void> {
    const { node, l1, submitter } = this.config;
    if (this.pending.size === 0) {
      return;
    }
    const { executor } = await this.#context();
    const [{ timestamp }, quote] = await Promise.all([l1.getBlock(), this.#quote()]);
    const ready: { tracked: TrackedRequest; call: ReturnType<typeof toRelayCall> }[] = [];
    for (const tracked of this.pending.values()) {
      const { id, request, params } = tracked;
      if (request.deadline < timestamp) {
        this.pending.delete(id);
        this.log.info(`Relay request ${id} expired`);
        continue;
      }
      if (this.executed.has(id)) {
        continue;
      }
      let preconditionWitness: OutboxWitness | undefined;
      if (params.preconditionMessage !== undefined) {
        const witness = await node.getL2ToL1MembershipWitness(
          params.preconditionMessageTx ?? tracked.txHash,
          Fr.fromHexString(params.preconditionMessage),
        );
        if (!witness) {
          continue;
        }
        preconditionWitness = toOutboxWitness(witness);
      }
      ready.push({ tracked, call: toRelayCall(request, params.args, preconditionWitness) });
      if (ready.length === (this.config.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)) {
        break;
      }
    }
    if (ready.length === 0) {
      return;
    }
    const sender = { account: submitter.address, gas: MAX_TX_GAS, ...quote.fees };
    const stateOverride = [{ address: submitter.address, balance: SIMULATED_SENDER_BALANCE }];
    let batch = ready;
    for (;;) {
      const call = {
        address: executor,
        abi: RelayExecutorV2Abi,
        functionName: 'executeBatch',
        args: [batch.map(({ call }) => call)],
      } as const;
      let outcomes: readonly { status: number; owed: bigint }[];
      try {
        ({
          result: [, , outcomes],
        } = await l1.simulateContract({ ...call, ...sender, stateOverride }));
      } catch (err) {
        this.log.warn(`A batch of ${batch.length} relay requests cannot run now: ${String(err)}`);
        if (batch.length === 1) {
          return;
        }
        batch = batch.slice(0, Math.ceil(batch.length / 2));
        continue;
      }
      const paid = batch.filter((_, i) => outcomes[i].status === 1);
      if (paid.length !== batch.length) {
        for (const [i, { tracked }] of batch.entries()) {
          if (outcomes[i].status !== 1) {
            this.log.info(`Relay request ${tracked.id} would fail now (status ${outcomes[i].status})`);
          }
        }
        if (paid.length === 0) {
          return;
        }
        batch = paid;
        continue;
      }
      const owed = outcomes.reduce((sum, { owed }) => sum + owed, 0n);
      const gas = await l1.estimateContractGas({ ...call, ...sender });
      const settleGas = SETTLE_GAS_PER_REQUEST * BigInt(batch.length);
      if (!this.#covers(`A batch of ${batch.length} relay requests`, owed, gas + settleGas, quote)) {
        return;
      }
      await this.#sendBatch(
        batch.map(({ tracked }) => tracked),
        { to: executor, data: encodeFunctionData(call), gas: withBuffer(gas), ...quote.fees },
      );
      return;
    }
  }

  async #sendBatch(batch: TrackedRequest[], tx: L1Tx): Promise<void> {
    const forget = () => {
      let changed = false;
      for (const { id } of batch) {
        changed = this.executed.delete(id) || changed;
      }
      if (changed) {
        this.#save();
      }
    };
    try {
      const { hash, receipt } = await this.config.submitter.send(tx, l1TxHash => {
        for (const { id, request, seq, txHash } of batch) {
          this.executed.set(id, { id, request, seq, l2TxHash: txHash.toString(), l1TxHash });
        }
        this.#save();
      });
      this.inFlight.push(
        receipt
          .then(mined => {
            if (mined?.status !== 'success') {
              this.log.warn(`L1 transaction ${hash} ${mined ? 'reverted' : 'can no longer land'}`);
              forget();
              return;
            }
            this.log.info(`Executed ${batch.length} relay requests in L1 transaction ${hash}`);
          })
          .catch(err => this.log.warn(`L1 transaction ${hash} has no outcome: ${String(err)}`)),
      );
    } catch (err) {
      forget();
      throw err;
    }
  }

  async #resolve(): Promise<void> {
    const unresolved = [...this.executed.values()].filter(({ receipt }) => !receipt);
    if (unresolved.length === 0) {
      return;
    }
    const { l1 } = this.config;
    const { executor, settleWindow } = await this.#context();
    const { timestamp } = await l1.getBlock();
    const mined = new Map<Hex, TransactionReceipt | undefined>();
    for (const entry of unresolved) {
      if (!mined.has(entry.l1TxHash)) {
        try {
          mined.set(entry.l1TxHash, await l1.getTransactionReceipt({ hash: entry.l1TxHash }));
        } catch (err) {
          if (!(err instanceof TransactionReceiptNotFoundError)) {
            throw err;
          }
          mined.set(entry.l1TxHash, undefined);
        }
      }
      const receipt = mined.get(entry.l1TxHash);
      if (receipt?.status === 'success' && (await this.#record(executor, entry, receipt))) {
        this.pending.delete(entry.id);
        this.log.info(`Relay request ${entry.id} ran in L1 transaction ${entry.l1TxHash}`);
      } else if (receipt || lastDeadline(entry.request) + settleWindow < timestamp) {
        this.executed.delete(entry.id);
        this.log.warn(`Relay request ${entry.id} did not run in L1 transaction ${entry.l1TxHash}`);
      }
    }
    this.#save();
  }

  async #record(executor: Address, entry: ExecutedV2Record, mined: TransactionReceipt): Promise<boolean> {
    const own = mined.logs.filter(log => isAddressEqual(log.address, executor));
    const batch = parseEventLogs({ abi: RelayExecutorV2Abi, eventName: 'BatchExecuted', logs: own }).find(log =>
      isAddressEqual(log.args.payee, this.payee),
    );
    if (!batch) {
      return false;
    }
    const outcomes = decodeV2Outcomes(batch.args.outcomes);
    const index = outcomes.findIndex(o => o.id.toLowerCase() === entry.id.toLowerCase());
    if (index < 0) {
      return false;
    }
    const apps = outcomes.map(o => this.executed.get(o.id)?.request.app);
    if (apps.some(app => app === undefined)) {
      return false;
    }
    const { timestamp } = await this.config.l1.getBlock({ blockHash: mined.blockHash });
    entry.receipt = {
      payee: this.payee,
      position: batch.args.position,
      root: batch.args.root,
      executedAt: timestamp,
      index,
      outcome: outcomes[index],
    };
    entry.batch = outcomes.map((outcome: V2Outcome, i) => ({ app: apps[i]!, outcome }));
    return true;
  }

  async #settle(): Promise<void> {
    const { node, l1, vault } = this.config;
    const { outbox, settleWindow, domain } = await this.#context();
    const { timestamp } = await l1.getBlock();
    const items: V2SettleItem[] = [];
    let changed = false;
    for (const entry of this.executed.values()) {
      const { receipt, batch } = entry;
      if (!receipt || !batch || items.length === MAX_SETTLE_PER_TX) {
        continue;
      }
      if (receipt.outcome.status !== 1 || receipt.executedAt + settleWindow < timestamp) {
        this.executed.delete(entry.id);
        changed = true;
        this.log.warn(`Relay request ${entry.id} can no longer be settled`);
        continue;
      }
      if (await l1.readContract({ address: vault, abi: RelayVaultV2Abi, functionName: 'isSpent', args: [entry.seq] })) {
        this.executed.delete(entry.id);
        changed = true;
        this.log.info(`Relay request ${entry.id} is settled`);
        continue;
      }
      const witness = await node.getL2ToL1MembershipWitness(
        TxHash.fromString(entry.l2TxHash),
        v2RequestMessageLeaf(entry.id, entry.seq, domain),
      );
      if (!witness) {
        continue;
      }
      const epochRoot = await l1.readContract({
        address: outbox,
        abi: OUTBOX_ABI,
        functionName: 'getRootData',
        args: [BigInt(witness.epochNumber), BigInt(witness.numCheckpointsInEpoch)],
      });
      if (BigInt(epochRoot) === 0n) {
        continue;
      }
      const path = toOutboxWitness(witness);
      items.push({
        app: entry.request.app,
        receipt,
        batch,
        epoch: path.epoch,
        numCheckpoints: Number(path.numCheckpointsInEpoch),
        outbox: { leafIndex: path.leafIndex, path: path.path },
        seq: entry.seq,
      });
    }
    if (changed) {
      this.#save();
    }
    if (items.length === 0) {
      return;
    }
    const { apps, groups } = v2SettleArgs(items);
    const call = { address: vault, abi: RelayVaultV2Abi, functionName: 'settle', args: [apps, groups] } as const;
    const quote = await this.#quote();
    const gas = await l1.estimateContractGas({ ...call, account: this.payee });
    const { hash, receipt } = await this.config.submitter.send({
      to: vault,
      data: encodeFunctionData(call),
      gas: withBuffer(gas),
      ...quote.fees,
    });
    this.inFlight.push(
      receipt
        .then(mined => {
          if (mined?.status !== 'success') {
            this.log.warn(`Settle transaction ${hash} ${mined ? 'reverted' : 'can no longer land'}`);
            return;
          }
          for (const item of items) {
            this.executed.delete(item.receipt.outcome.id);
          }
          this.#save();
          this.log.info(`Settled ${items.length} relay requests in L1 transaction ${hash}`);
        })
        .catch(err => this.log.warn(`Settle transaction ${hash} has no outcome: ${String(err)}`)),
    );
  }

  async #withdraw(): Promise<void> {
    const { l1, vault, withdrawTo, minWithdrawal } = this.config;
    if (!withdrawTo) {
      return;
    }
    const balance = await l1.readContract({
      address: vault,
      abi: RelayVaultV2Abi,
      functionName: 'balances',
      args: [this.payee],
    });
    if (balance === 0n || balance < (minWithdrawal ?? 0n)) {
      return;
    }
    const call = {
      address: vault,
      abi: RelayVaultV2Abi,
      functionName: 'withdraw',
      args: [balance, withdrawTo],
    } as const;
    const quote = await this.#quote();
    const gas = await l1.estimateContractGas({ ...call, account: this.payee });
    const { hash, receipt } = await this.config.submitter.send({
      to: vault,
      data: encodeFunctionData(call),
      gas: withBuffer(gas),
      ...quote.fees,
    });
    this.inFlight.push(
      receipt
        .then(mined => {
          if (mined?.status === 'success') {
            this.log.info(`Withdrew ${balance} AZTEC wei to ${withdrawTo} in L1 transaction ${hash}`);
          }
        })
        .catch(err => this.log.warn(`Withdrawal ${hash} has no outcome: ${String(err)}`)),
    );
  }

  async #quote(): Promise<Quote> {
    const { l1 } = this.config;
    const { rollup } = await this.#context();
    const [fees, block, ethPerFeeAsset] = await Promise.all([
      l1.estimateFeesPerGas(),
      l1.getBlock({ blockTag: 'pending' }),
      l1.readContract({ address: rollup, abi: ROLLUP_ABI, functionName: 'getEthPerFeeAsset' }),
    ]);
    return { fees, baseFee: block.baseFeePerGas ?? 0n, ethPerFeeAsset };
  }

  #covers(what: string, payment: bigint, gas: bigint, quote: Quote): boolean {
    const cost = gas * (quote.baseFee + quote.fees.maxPriorityFeePerGas);
    const paymentInEth = feeAssetToEth(payment, quote.ethPerFeeAsset);
    if (paymentInEth < cost) {
      this.log.debug(`${what} pays ${paymentInEth} wei, below its cost of ${cost} wei`);
    }
    return paymentInEth >= cost;
  }

  #save(): void {
    saveExecutedV2(this.config.statePath, [...this.executed.values()]);
  }
}

function withBuffer(gas: bigint): bigint {
  const buffered = (gas * GAS_LIMIT_BUFFER_PERCENT) / 100n;
  return buffered < MAX_TX_GAS ? buffered : MAX_TX_GAS;
}
