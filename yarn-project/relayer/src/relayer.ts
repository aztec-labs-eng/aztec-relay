import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec-labs/aztec.js/events';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { BlockNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { sleep } from '@aztec-labs/foundation/sleep';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { L2BlockId } from '@aztec-labs/stdlib/block';
import { EpochProvingJobTerminalState, type ProverNodeApi } from '@aztec-labs/stdlib/interfaces/server';
import { type L2ToL1MembershipWitness, getL2ToL1MessageLeafId } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { ProofTimestamperAbi, RelayExecutorAbi, RelayVaultAbi } from '@aztec-relay/l1-contracts';
import { RelayLedgerContract } from '@aztec-relay/noir-contracts.js/RelayLedger';
import {
  type MessageDomain,
  type OutboxWitness,
  type ReceiptWitness,
  type RelayRequest,
  type RelayRequestParams,
  computeRequestId,
  decodeRelayRequests,
  feeAssetToEth,
  gasPayment,
  lastDeadline,
  receiptLeaf,
  requestMessageLeaf,
  toOutboxWitness,
  toRelayCall,
  toRelayRequest,
} from '@aztec-relay/relay-lib';

import {
  type Address,
  BaseError,
  type Chain,
  ContractFunctionRevertedError,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  type Transport,
  encodeFunctionData,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
} from 'viem';

import { type ExecutedRecord, loadExecuted, saveExecuted } from './store.js';
import type { L1Tx, Submitter } from './submitter.js';

export interface ProverConfig {
  node: Pick<ProverNodeApi, 'startProof' | 'getJobs'>;
  provingCostPerCheckpoint: bigint;
  provingSeconds: bigint;
}

export interface RelayerConfig {
  node: AztecNode;
  // Every read goes here. The submitter chooses where a tx goes.
  l1: PublicClient<Transport, Chain>;
  submitter: Submitter;
  ledger: AztecAddress;
  vault: Address;
  // The file that keeps the executed requests across restarts.
  statePath: string;
  prover?: ProverConfig;
  pollIntervalMs?: number;
}

interface TrackedRequest {
  id: Hex;
  request: RelayRequest;
  params: RelayRequestParams;
  txHash: TxHash;
  blockNumber: number;
  leaf: Fr;
  dueAt: number;
  failedTries: number;
  failedTxs: number;
}

// A request that the relayer signed an `executeBatch` for and has not claimed.
interface ExecutedRequest extends ExecutedRecord {
  id: Hex;
  // Unset until `#resolve` has read the receipt of `l1TxHash`.
  receipt?: ReceiptWitness;
}

interface SendHandlers {
  onSigned?: (hash: Hex) => void;
  onSuccess: () => void;
  onFailure?: () => void;
}

interface InFlightTx {
  request?: TrackedRequest;
  outcome: Promise<'reverted' | 'died' | undefined>;
}

interface Quote {
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  baseFee: bigint;
  ethPerFeeAsset: bigint;
}

const ROLLUP_ABI = parseAbi([
  'function getEthPerFeeAsset() view returns (uint256)',
  'function getFirstProvenBy(uint256 checkpoint) view returns (address)',
  'function getProvenCheckpointNumber() view returns (uint256)',
]);
const OUTBOX_ABI = parseAbi([
  'function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) view returns (bool)',
]);
const GAS_LIMIT_BUFFER_PERCENT = 120n;
// The most gas that a tx of the relayer gets: the cap of EIP-7825. With EIP-8037, a tx with more pays for new state
// out of gas that `gasleft()` does not count, and the executor measures less than the call cost.
const MAX_TX_GAS = 2n ** 24n;
// The relayer's ETH in a simulation. Geth and Anvil simulate only for a sender that can pay the gas cap times
// `maxFeePerGas`, far more than most relays cost. The gas estimate still checks the real balance, so a lack of ETH
// shows before submission. Setting `maxUint256` instead would overflow when the call pays ETH back to the sender.
const SIMULATED_SENDER_BALANCE = 2n ** 128n;
// A later `claim` of one request can cost about 88k gas, plus up to four new storage slots, one for a latency tip.
const CLAIM_GAS_ALLOWANCE = 175_000n;
// As many claims as fit one tx under the gas cap.
const MAX_CLAIMS_PER_TX = Number(MAX_TX_GAS / withBuffer(CLAIM_GAS_ALLOWANCE));
const LATENCY_TIP_CLAIM_GAS_ALLOWANCE = 250_000n;
const MAX_LATENCY_TIP_CLAIMS_PER_TX = Number(MAX_TX_GAS / withBuffer(LATENCY_TIP_CLAIM_GAS_ALLOWANCE));
const PAYOUT = { relay: 1, latencyTip: 2 } as const;
type Payout = (typeof PAYOUT)[keyof typeof PAYOUT];
const PROOF_GAS = 1_500_000n;
const PROOF_GAS_PER_CHECKPOINT = 37_000n;
const PROVER_NODE_SYNC_MS = 1000;
const TX_BASE_GAS = 21_000n;
const L1_BLOCKS_PER_DAY = 7_200n;
const RETRY_BACKOFF_MS = 1000;
const MAX_RETRY_BACKOFF_MS = 15 * 60 * 1000;

export class Relayer {
  private readonly log = createLogger('aztec-relay:relayer');
  private readonly pending = new Map<Hex, TrackedRequest>();
  private readonly executed = new Map<Hex, ExecutedRequest>();
  private readonly latencyTips = new Map<Hex, TrackedRequest>();
  private proofJob?: string;
  private proofStartedAt?: bigint;
  private readonly loop: RunningPromise;
  private readonly inFlight: InFlightTx[] = [];
  private scanned?: L2BlockId;
  private provenBlockNumber?: number;
  private l1Context?: {
    executor: Address;
    rollup: Address;
    timestamper: Address;
    outbox: Address;
    claimWindow: bigint;
    domain: MessageDomain;
    debitSelector: FunctionSelector;
  };

  constructor(private readonly config: RelayerConfig) {
    this.loop = new RunningPromise(() => this.runOnce(), this.log, config.pollIntervalMs ?? 1000);
    for (const record of loadExecuted(config.statePath)) {
      const id = computeRequestId(record.request);
      this.executed.set(id, { ...record, id });
    }
    // A path that cannot be written fails here, not at the first execution.
    this.#save();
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
    await this.#resolve().catch(err => this.log.warn(`Cannot read the outcome of an execution now: ${String(err)}`));
    await this.#prove().catch(err => this.log.warn(`Cannot start a proof now: ${String(err)}`));
    try {
      // The txs of one poll go out back to back, at serial nonces. The claim goes first: when a tx dies under
      // Flashbots Protect, the later nonces of its poll cannot land either, and a claim is the least likely to die.
      // A claim that fails must not hold the executions back.
      await this.#claim().catch(err => this.log.warn(`Cannot claim now: ${String(err)}`));
      await this.#claimLatencyTips().catch(err => this.log.warn(`Cannot claim latency tips now: ${String(err)}`));
      await this.#execute();
    } finally {
      // The poll ends when each of its txs is in a block or dead, so the next poll starts from the nonce of the chain.
      await this.#endPoll();
    }
  }

  async #endPoll(): Promise<void> {
    const sent = this.inFlight.splice(0);
    const outcomes = await Promise.all(sent.map(({ outcome }) => outcome));
    const firstDied = outcomes.indexOf('died');
    sent.forEach(({ request }, i) => {
      if (request && (outcomes[i] === 'reverted' || i === firstDied)) {
        request.dueAt = Date.now() + backoffMs(++request.failedTxs);
      }
    });
  }

  async #context() {
    if (!this.l1Context) {
      const { l1, vault, ledger } = this.config;
      const [executor, rollup, timestamper, outbox, rollupVersion, claimWindow] = await Promise.all([
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'EXECUTOR' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'ROLLUP' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'TIMESTAMPER' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'OUTBOX' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'VERSION' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'CLAIM_WINDOW' }),
      ]);
      const debit = RelayLedgerContract.artifact.nonDispatchPublicFunctions.find(fn => fn.name === '_request_relay')!;
      this.l1Context = {
        executor,
        rollup,
        timestamper,
        outbox,
        claimWindow,
        domain: { ledger, vault, rollupVersion, chainId: BigInt(l1.chain.id) },
        debitSelector: await FunctionSelector.fromNameAndParameters(debit.name, debit.parameters),
      };
    }
    return this.l1Context;
  }

  async #sync(): Promise<void> {
    const { node, ledger } = this.config;
    // The scan goes up to the proposed tip, so the relayer finds a request before its checkpoint is on L1.
    const { proposed, proven } = await node.getChainTips();
    if (proven.block.number !== this.provenBlockNumber) {
      this.provenBlockNumber = proven.block.number;
      const now = Date.now();
      for (const tracked of this.pending.values()) {
        tracked.dueAt = now;
        tracked.failedTries = 0;
      }
    }
    // Older requests are skipped at startup: the node drops the payload of a tx once the tx is finalized.
    this.scanned ??= proven.block;
    // A block that is not proven can still be replaced. If the last scanned block was replaced, the scan starts
    // again from the proven tip.
    if (this.scanned.number > proven.block.number) {
      const block = await node.getBlockData(this.scanned.number);
      if (block?.blockHash.toString() !== this.scanned.hash) {
        this.log.warn(`Block ${this.scanned.number} was replaced, so the scan restarts from the proven tip`);
        // The scan finds again the requests and latency tips still in the chain.
        for (const { id, blockNumber } of [...this.pending.values()]) {
          if (blockNumber > proven.block.number) {
            this.pending.delete(id);
          }
        }
        for (const { id, blockNumber } of [...this.latencyTips.values()]) {
          if (blockNumber > proven.block.number) {
            this.latencyTips.delete(id);
          }
        }
        this.scanned = proven.block;
      }
    }
    if (proposed.number <= this.scanned.number) {
      return;
    }
    const seen = new Set<string>();
    let afterEvent: EventCursor | undefined;
    do {
      const { events, nextCursor } = await getPublicEvents(node, RelayLedgerContract.events.RelayRequested, {
        contractAddress: ledger,
        fromBlock: BlockNumber(this.scanned.number + 1),
        toBlock: BlockNumber(proposed.number + 1),
        afterEvent,
      });
      for (const { metadata } of events) {
        if (metadata.txHash && !seen.has(metadata.txHash.toString())) {
          seen.add(metadata.txHash.toString());
          await this.#track(metadata.txHash);
        }
      }
      afterEvent = nextCursor;
    } while (afterEvent);
    this.scanned = proposed;
  }

  async #track(txHash: TxHash): Promise<void> {
    const { node, ledger, prover } = this.config;
    const { domain, debitSelector } = await this.#context();
    const [tx, effect] = await Promise.all([node.getTxByHash(txHash), node.getTxEffect(txHash)]);
    if (!tx || !effect) {
      this.log.warn(`The node no longer holds tx ${txHash.toString()}, so its relay requests are lost`);
      return;
    }
    for (const { app, params } of decodeRelayRequests(tx, ledger, debitSelector)) {
      const request = toRelayRequest(app, params);
      const id = computeRequestId(request);
      const leaf = requestMessageLeaf(id, domain);
      // The payload is trusted only if the tx sent the message of the request that it describes.
      if (!effect.data.l2ToL1Msgs.some(message => message.equals(leaf))) {
        this.log.warn(`Tx ${txHash.toString()} carries a relay payload without its request message`);
        continue;
      }
      const tracked = {
        id,
        request,
        params,
        txHash,
        blockNumber: effect.l2BlockNumber,
        leaf,
        dueAt: Date.now(),
        failedTries: 0,
        failedTxs: 0,
      };
      if (prover && request.latencyTip > 0n) {
        this.latencyTips.set(id, tracked);
        this.log.info(`Discovered latency tip of ${request.latencyTip} AZTEC wei on relay request ${id}`);
      }
      const executed = this.executed.get(id);
      // After its block is dropped, a request can come back in another tx. The claim needs the witness of that tx.
      if (executed && !executed.l2TxHash.equals(txHash)) {
        executed.l2TxHash = txHash;
        this.#save();
      }
      this.pending.set(id, tracked);
      this.log.info(`Discovered relay request ${id}`);
    }
  }

  // Proves the next epoch when it holds an unproven latency tip and its latency tips pay for the proof.
  async #prove(): Promise<void> {
    const { node, l1, prover } = this.config;
    if (!prover || this.latencyTips.size === 0) {
      return;
    }
    if (this.proofJob !== undefined) {
      const status = (await prover.node.getJobs()).find(({ uuid }) => uuid === this.proofJob)?.status;
      if (status !== undefined && !EpochProvingJobTerminalState.includes(status)) {
        return;
      }
      this.proofJob = undefined;
    }
    const { checkpointed, proven } = await node.getChainTips();
    const unproven = [...this.latencyTips.values()]
      .filter(({ blockNumber }) => blockNumber > proven.block.number)
      .sort((a, b) => a.blockNumber - b.blockNumber);
    if (unproven.length === 0 || unproven[0].blockNumber > checkpointed.block.number) {
      return;
    }
    const { rollup } = await this.#context();
    const [{ timestamp }, provenOnL1] = await Promise.all([
      l1.getBlock(),
      l1.readContract({ address: rollup, abi: ROLLUP_ABI, functionName: 'getProvenCheckpointNumber' }),
    ]);
    if (
      provenOnL1 !== BigInt(proven.checkpoint.number) ||
      (this.proofStartedAt !== undefined && timestamp < this.proofStartedAt + prover.provingSeconds)
    ) {
      return;
    }
    const { epochNumber } = await node.getTxReceipt(unproven[0].txHash);
    if (epochNumber === undefined) {
      return;
    }
    const checkpoints = await node.getCheckpointsData({ epoch: EpochNumber(epochNumber) });
    const first = checkpoints.at(0);
    const last = checkpoints.at(-1);
    if (!first || !last || first.checkpointNumber > proven.checkpoint.number + 1) {
      return;
    }
    const lastBlock = last.startBlock + last.blockCount - 1;
    const quote = await this.#quote();
    const covered = unproven.filter(
      tracked =>
        tracked.blockNumber <= lastBlock &&
        tracked.request.latencyDeadline >= timestamp + prover.provingSeconds &&
        this.#paysClaim(tracked, quote),
    );
    if (covered.length === 0) {
      return;
    }
    const reward = covered.reduce((sum, { request }) => sum + request.latencyTip, 0n);
    const count = BigInt(checkpoints.length);
    const gas = PROOF_GAS + PROOF_GAS_PER_CHECKPOINT * count + LATENCY_TIP_CLAIM_GAS_ALLOWANCE * BigInt(covered.length);
    const what = `The proof of epoch ${epochNumber} through checkpoint ${last.checkpointNumber}`;
    if (!this.#covers(what, reward - prover.provingCostPerCheckpoint * count, gas, quote)) {
      return;
    }
    await sleep(PROVER_NODE_SYNC_MS);
    this.proofJob = await prover.node.startProof(epochNumber);
    this.proofStartedAt = timestamp;
    this.log.info(`${what} started for ${covered.length} latency tips of ${reward} AZTEC wei`);
  }

  async #execute(): Promise<void> {
    if (this.pending.size === 0) {
      return;
    }
    const { l1 } = this.config;
    const { executor } = await this.#context();
    const [{ number, timestamp }, quote] = await Promise.all([l1.getBlock(), this.#quote()]);
    const fromBlock = number > L1_BLOCKS_PER_DAY ? number - L1_BLOCKS_PER_DAY : 0n;
    const now = Date.now();
    for (const tracked of [...this.pending.values()].sort((a, b) => a.failedTxs - b.failedTxs)) {
      const { id, request } = tracked;
      if (request.deadline < timestamp) {
        this.pending.delete(id);
        this.log.info(`Relay request ${id} expired`);
        continue;
      }
      if (now < tracked.dueAt) {
        continue;
      }
      if (!this.#covers(`The relay tip of relay request ${id}`, request.relayTip, TX_BASE_GAS, quote)) {
        continue;
      }
      try {
        // Check if a pending relay request was already executed and delete if yes.
        const [ran] = await l1.getContractEvents({
          address: executor,
          abi: RelayExecutorAbi,
          eventName: 'CallExecuted',
          args: { requestId: id },
          fromBlock,
        });
        if (ran) {
          this.pending.delete(id);
          this.log.info(`Relay request ${id} is done: its call ran in L1 transaction ${ran.transactionHash}`);
          continue;
        }
        if (this.executed.has(id)) {
          continue;
        }
        if (await this.#executeOne(tracked, quote)) {
          continue;
        }
      } catch (err) {
        this.log.warn(`Relay request ${id} cannot run now: ${String(err)}`);
        if (!isRevert(err)) {
          continue;
        }
      }
      tracked.dueAt = Date.now() + backoffMs(++tracked.failedTries);
    }
  }

  async #executeOne(tracked: TrackedRequest, quote: Quote): Promise<boolean> {
    const { node, l1, submitter, vault } = this.config;
    const { executor } = await this.#context();
    const { id, request, params } = tracked;

    const requestWitness = await node.getL2ToL1MembershipWitness(tracked.txHash, tracked.leaf);
    let preconditionWitness: OutboxWitness | undefined;
    if (params.preconditionMessage !== undefined) {
      // The call consumes a precondition message, so it waits for the proof of the tx that sent the message.
      // Without a `preconditionMessageTx`, that is the request's own tx.
      const witness = await node.getL2ToL1MembershipWitness(
        params.preconditionMessageTx ?? tracked.txHash,
        Fr.fromHexString(params.preconditionMessage),
      );
      if (!witness) {
        return false;
      }
      preconditionWitness = toOutboxWitness(witness);
    }
    // A simulation without fees runs with a base fee of zero on some nodes, and then prices the gas at zero.
    // The simulation runs at the gas cap. A node's default is above it, and there the executor would measure less
    // than it does in the tx.
    const sender = { account: submitter.address, gas: MAX_TX_GAS, ...quote.fees };
    const stateOverride = [{ address: submitter.address, balance: SIMULATED_SENDER_BALANCE }];

    if (requestWitness) {
      const call = {
        address: vault,
        abi: RelayVaultAbi,
        functionName: 'executeAndClaim',
        args: [[toRelayCall(request, params.args, preconditionWitness)], [toOutboxWitness(requestWitness)]],
      } as const;
      const { result: payment } = await l1.simulateContract({ ...call, ...sender, stateOverride });
      const gas = await l1.estimateContractGas({ ...call, ...sender });
      if (!this.#covers(`Relay request ${id}`, payment, gas, quote)) {
        return false;
      }
      await this.#send(
        { to: vault, data: encodeFunctionData(call), gas: withBuffer(gas), ...quote.fees },
        {
          onSuccess: () => {
            this.pending.delete(id);
            this.log.info(`Executed and claimed relay request ${id} for ${payment} AZTEC wei`);
          },
        },
        tracked,
      );
      return true;
    }

    const slot = this.#freeSlot();
    const call = {
      address: executor,
      abi: RelayExecutorAbi,
      functionName: 'executeBatch',
      args: [[toRelayCall(request, params.args, preconditionWitness)], slot],
    } as const;
    const { result } = await l1.simulateContract({ ...call, ...sender, stateOverride });
    const gas = await l1.estimateContractGas({ ...call, ...sender });
    const payment = gasPayment(request, result[1][0], quote.baseFee, quote.ethPerFeeAsset) + request.relayTip;
    if (!this.#covers(`Relay request ${id}`, payment, gas + CLAIM_GAS_ALLOWANCE, quote)) {
      return false;
    }
    // The entry is on disk before the tx can land, so a stop or a crash keeps it. A tx that lands leaves the entry
    // to the next `#resolve`. A tx that does not deletes it, and the request stays in `pending`.
    const forget = () => {
      if (this.executed.delete(id)) {
        this.#save();
      }
    };
    try {
      await this.#send(
        { to: executor, data: encodeFunctionData(call), gas: withBuffer(gas), ...quote.fees },
        {
          onSigned: l1TxHash => {
            this.executed.set(id, { id, request, l2TxHash: tracked.txHash, l1TxHash, slot });
            this.#save();
          },
          onSuccess: () => {
            this.pending.delete(id);
            this.log.info(`Executed relay request ${id}`);
          },
          onFailure: forget,
        },
        tracked,
      );
    } catch (err) {
      // The tx did not go out.
      forget();
      throw err;
    }
    return true;
  }

  // An entry has no receipt until this reads the receipt of its tx: on the poll after the tx, or after a restart.
  async #resolve(): Promise<void> {
    const unresolved = [...this.executed.values()].filter(({ receipt }) => !receipt);
    if (unresolved.length === 0) {
      return;
    }
    const { l1 } = this.config;
    const { executor, claimWindow } = await this.#context();
    const { timestamp } = await l1.getBlock();
    for (const entry of unresolved) {
      let mined: TransactionReceipt | undefined;
      try {
        mined = await l1.getTransactionReceipt({ hash: entry.l1TxHash });
      } catch (err) {
        if (!(err instanceof TransactionReceiptNotFoundError)) {
          throw err;
        }
      }
      const receipt = mined?.status === 'success' ? this.#receiptWitness(executor, entry, mined.logs) : undefined;
      // A tx without a receipt past its deadline cannot land: the executor rejects the call. A node can serve a
      // receipt late, so an entry without one waits out the claim window, as an entry without a proof does.
      if (receipt) {
        entry.receipt = receipt;
        this.pending.delete(entry.id);
        this.log.info(`Relay request ${entry.id} ran in L1 transaction ${entry.l1TxHash}`);
      } else if (mined || lastDeadline(entry.request) + claimWindow < timestamp) {
        this.executed.delete(entry.id);
        this.#save();
        this.log.warn(`Relay request ${entry.id} did not run in L1 transaction ${entry.l1TxHash}`);
      }
    }
  }

  // The target can emit logs that look like the executor's, and it can call the executor itself. Only the executor's
  // batch for this account in the entry's slot is the receipt, and its root is the leaf of the one call.
  #receiptWitness(
    executor: Address,
    { id, slot }: ExecutedRequest,
    logs: TransactionReceipt['logs'],
  ): ReceiptWitness | undefined {
    const own = logs.filter(log => isAddressEqual(log.address, executor));
    const batch = parseEventLogs({ abi: RelayExecutorAbi, eventName: 'BatchExecuted', logs: own }).find(
      log => isAddressEqual(log.args.relayer, this.config.submitter.address) && log.args.slot === slot,
    )?.args;
    const gasUsed = parseEventLogs({ abi: RelayExecutorAbi, eventName: 'CallExecuted', logs: own })
      .map(log => log.args.gasUsed)
      .find(used => receiptLeaf(id, used) === batch?.receiptsRoot);
    if (batch === undefined || gasUsed === undefined) {
      return undefined;
    }
    return { slot, batch: batch.batch, gasUsed, leafIndex: 0n, path: [] };
  }

  #freeSlot(): bigint {
    const used = new Set([...this.executed.values()].map(({ slot }) => slot));
    let slot = 0n;
    while (used.has(slot)) {
      slot++;
    }
    return slot;
  }

  async #claim(): Promise<void> {
    if (this.executed.size === 0) {
      return;
    }
    const { node, l1, submitter, vault } = this.config;
    const { claimWindow, domain } = await this.#context();
    const { timestamp } = await l1.getBlock();
    // The estimate fails above the gas cap, so no claim tx goes out with less gas than it needs.
    const call = {
      address: vault,
      abi: RelayVaultAbi,
      functionName: 'claim',
      account: submitter.address,
      gas: MAX_TX_GAS,
    } as const;
    const ids: Hex[] = [];
    const claims = [];
    for (const { id, request, l2TxHash, receipt } of this.executed.values()) {
      if (!receipt) {
        continue;
      }
      const witness = await node.getL2ToL1MembershipWitness(l2TxHash, requestMessageLeaf(id, domain));
      if (!witness) {
        // Past the claim window, anyone can refund the request.
        if (lastDeadline(request) + claimWindow < timestamp) {
          this.executed.delete(id);
          this.#save();
          this.log.warn(`Relay request ${id} was not proven within its claim window`);
        }
        continue;
      }
      if (await this.#isSettled(id, witness, PAYOUT.relay)) {
        this.executed.delete(id);
        this.#save();
        this.log.warn(`Relay request ${id} was claimed or refunded before this claim`);
        continue;
      }
      const claim = { request, outbox: toOutboxWitness(witness), receipt };
      try {
        // One claim that reverts must not block the others. It stays for the next poll.
        await l1.simulateContract({ ...call, args: [[claim]] });
      } catch (err) {
        this.log.warn(`Relay request ${id} cannot be claimed now: ${String(err)}`);
        continue;
      }
      ids.push(id);
      claims.push(claim);
      // The other claims go in the next poll.
      if (claims.length === MAX_CLAIMS_PER_TX) {
        break;
      }
    }
    if (claims.length === 0) {
      return;
    }
    const [gas, fees] = await Promise.all([
      l1.estimateContractGas({ ...call, args: [claims] }),
      l1.estimateFeesPerGas(),
    ]);
    const data = encodeFunctionData({ ...call, args: [claims] });
    await this.#send(
      { to: vault, data, gas: withBuffer(gas), ...fees },
      {
        onSuccess: () => {
          for (const id of ids) {
            this.executed.delete(id);
          }
          this.#save();
          this.log.info(`Claimed ${claims.length} relay requests`);
        },
      },
    );
  }

  async #claimLatencyTips(): Promise<void> {
    if (this.latencyTips.size === 0) {
      return;
    }
    const { node, l1, submitter, vault } = this.config;
    const { rollup, timestamper, claimWindow } = await this.#context();
    const [{ timestamp }, quote] = await Promise.all([l1.getBlock(), this.#quote()]);
    const call = {
      address: vault,
      abi: RelayVaultAbi,
      functionName: 'claimLatencyTips',
      account: submitter.address,
      gas: MAX_TX_GAS,
    } as const;
    const ids: Hex[] = [];
    const claims = [];
    let total = 0n;
    for (const tracked of [...this.latencyTips.values()]) {
      const { id, request, txHash, blockNumber, leaf } = tracked;
      const drop = (why: string) => {
        this.latencyTips.delete(id);
        this.log.info(`The latency tip of relay request ${id} ${why}`);
      };
      const expired = lastDeadline(request) + claimWindow < timestamp;
      try {
        const [witness, block] = await Promise.all([
          node.getL2ToL1MembershipWitness(txHash, leaf),
          node.getBlockData(BlockNumber(blockNumber)),
        ]);
        if (!witness || !block || !this.#paysClaim(tracked, quote)) {
          if (expired) {
            drop('was not claimed within its claim window');
          }
          continue;
        }
        const checkpoint = BigInt(block.checkpointNumber);
        const [settled, firstProver, proof] = await Promise.all([
          this.#isSettled(id, witness, PAYOUT.latencyTip),
          l1.readContract({ address: rollup, abi: ROLLUP_ABI, functionName: 'getFirstProvenBy', args: [checkpoint] }),
          this.#timestampedProof(timestamper, checkpoint),
        ]);
        if (settled || !isAddressEqual(firstProver, submitter.address)) {
          drop(settled ? 'was claimed or refunded before this claim' : `went to ${firstProver}`);
          continue;
        }
        if (!proof || proof.time > request.latencyDeadline) {
          if (request.latencyDeadline < timestamp) {
            drop('has no recorded proof by its deadline');
          }
          continue;
        }
        const claim = { request, outbox: toOutboxWitness(witness), proofEnd: proof.end };
        await l1.simulateContract({ ...call, args: [[claim]] });
        ids.push(id);
        claims.push(claim);
        total += request.latencyTip;
      } catch (err) {
        this.log.warn(`The latency tip of relay request ${id} cannot be claimed now: ${String(err)}`);
        if (expired) {
          drop('was not claimed within its claim window');
        }
        continue;
      }
      if (claims.length === MAX_LATENCY_TIP_CLAIMS_PER_TX) {
        break;
      }
    }
    if (claims.length === 0) {
      return;
    }
    const gas = await l1.estimateContractGas({ ...call, args: [claims] });
    const data = encodeFunctionData({ ...call, args: [claims] });
    await this.#send(
      { to: vault, data, gas: withBuffer(gas), ...quote.fees },
      {
        onSuccess: () => {
          for (const id of ids) {
            this.latencyTips.delete(id);
          }
          this.log.info(`Claimed ${claims.length} latency tips for ${total} AZTEC wei`);
        },
      },
    );
  }

  async #timestampedProof(
    timestamper: Address,
    checkpoint: bigint,
  ): Promise<{ end: bigint; time: bigint } | undefined> {
    const { l1 } = this.config;
    try {
      const end = await l1.readContract({
        address: timestamper,
        abi: ProofTimestamperAbi,
        functionName: 'firstProof',
        args: [checkpoint],
      });
      const { time } = await l1.readContract({
        address: timestamper,
        abi: ProofTimestamperAbi,
        functionName: 'proofs',
        args: [end],
      });
      return { end, time };
    } catch (err) {
      if (isRevert(err)) {
        return undefined;
      }
      throw err;
    }
  }

  // Whether `payout` is settled. The first payout consumes the message, and `halfPaid` records it until the second.
  async #isSettled(id: Hex, witness: L2ToL1MembershipWitness, payout: Payout): Promise<boolean> {
    const { l1, vault } = this.config;
    const { outbox } = await this.#context();
    const consumed = await l1.readContract({
      address: outbox,
      abi: OUTBOX_ABI,
      functionName: 'hasMessageBeenConsumedAtEpoch',
      args: [BigInt(witness.epochNumber), getL2ToL1MessageLeafId(witness)],
    });
    if (!consumed) {
      return false;
    }
    const [paid] = await l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'halfPaid', args: [id] });
    const other = payout === PAYOUT.relay ? PAYOUT.latencyTip : PAYOUT.relay;
    return paid !== other;
  }

  #paysClaim({ id, request }: TrackedRequest, quote: Quote): boolean {
    return this.#covers(
      `The latency tip of relay request ${id}`,
      request.latencyTip,
      LATENCY_TIP_CLAIM_GAS_ALLOWANCE,
      quote,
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

  #save(): void {
    saveExecuted(this.config.statePath, [...this.executed.values()]);
  }

  #covers(what: string, payment: bigint, gas: bigint, quote: Quote): boolean {
    const cost = gas * (quote.baseFee + quote.fees.maxPriorityFeePerGas);
    const paymentInEth = feeAssetToEth(payment, quote.ethPerFeeAsset);
    if (paymentInEth < cost) {
      this.log.debug(`${what} pays ${paymentInEth} wei, below its cost of ${cost} wei`);
    }
    return paymentInEth >= cost;
  }

  // Sends the tx and returns, so the next tx of the poll can go out. `onSuccess` runs when the tx is in a block, and
  // `onFailure` when it reverts or dies. A tx without a known outcome runs neither.
  async #send(tx: L1Tx, { onSigned, onSuccess, onFailure }: SendHandlers, request?: TrackedRequest): Promise<void> {
    const { hash, receipt } = await this.config.submitter.send(tx, onSigned);
    const outcome = receipt
      .then(mined => {
        if (mined?.status === 'success') {
          onSuccess();
          return undefined;
        }
        this.log.warn(`L1 transaction ${hash} ${mined ? 'reverted' : 'can no longer land'}`);
        onFailure?.();
        return mined ? ('reverted' as const) : ('died' as const);
      })
      .catch(err => {
        this.log.warn(`L1 transaction ${hash} has no outcome: ${String(err)}`);
        return undefined;
      });
    this.inFlight.push({ request, outcome });
  }
}

function backoffMs(failures: number): number {
  return Math.min(RETRY_BACKOFF_MS * 2 ** (failures - 1), MAX_RETRY_BACKOFF_MS);
}

function isRevert(err: unknown): boolean {
  return err instanceof BaseError && err.walk(cause => cause instanceof ContractFunctionRevertedError) !== null;
}

function withBuffer(gas: bigint): bigint {
  const buffered = (gas * GAS_LIMIT_BUFFER_PERCENT) / 100n;
  return buffered < MAX_TX_GAS ? buffered : MAX_TX_GAS;
}
