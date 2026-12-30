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
import { getL2ToL1MessageLeafId } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { RelayExecutorAbi, RelayVaultAbi } from '@aztec-relay/l1-contracts';
import { RelayLedgerContract } from '@aztec-relay/noir-contracts.js/RelayLedger';
import {
  CLAIM_GAS_ALLOWANCE,
  LATENCY_TIP_GAS_ALLOWANCE,
  type MessageDomain,
  type OutboxWitness,
  PROOF_BASE_GAS,
  PROOF_GAS_PER_CHECKPOINT,
  type RelayRequest,
  type RelayRequestParams,
  claimBaseFee,
  computeRequestId,
  decodeRelayRequests,
  feeAssetToEth,
  lastDeadline,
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
  zeroAddress,
} from 'viem';

import type { Screener } from './screening/screener.js';
import { type RequestRecord, loadState, saveState } from './store.js';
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
  // The file that keeps the requests that are not settled across restarts.
  statePath: string;
  prover?: ProverConfig;
  screener?: Screener;
  oxide?: {
    isWithdrawal(params: RelayRequestParams): boolean;
    addFinalizationSignature(
      params: RelayRequestParams,
      messageTx: TxHash,
      witness: OutboxWitness,
    ): Promise<OutboxWitness>;
  };
  minRelayProfit?: bigint;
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

interface UnsettledRequest extends RequestRecord {
  id: Hex;
  // Whether this relayer is known to have run the request.
  confirmed: boolean;
  refundableAt: bigint;
  dueAt: number;
  failedTries: number;
}

interface Settlement {
  id: Hex;
  request: RelayRequest;
  outbox: OutboxWitness;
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
  'function getProvenCheckpointNumber() view returns (uint256)',
]);
const OUTBOX_ABI = parseAbi([
  'function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) view returns (bool)',
]);
const GAS_LIMIT_BUFFER_PERCENT = 120n;
// The most gas that a tx of the relayer gets: the cap of EIP-7825. With EIP-8037, a tx with more pays for new state
// out of gas that `gasleft()` does not count, and the executor measures less than the call cost.
const MAX_TX_GAS = 2n ** 24n;
const MAX_SETTLEMENT_GAS = CLAIM_GAS_ALLOWANCE + LATENCY_TIP_GAS_ALLOWANCE;
// As many settlements as fit one tx under the gas cap.
const MAX_SETTLEMENTS_PER_TX = Number(MAX_TX_GAS / withBuffer(MAX_SETTLEMENT_GAS));
const MAX_SETTLEMENT_DELAY = 7n * 24n * 60n * 60n;
const CLAIM_MARGIN = 60n * 60n;
const CLAIM_BASE_FEE_REFRESH_MS = 5 * 60 * 1000;
const PROVER_NODE_SYNC_MS = 1000;
const L1_BLOCKS_PER_DAY = 7_200n;
const RETRY_BACKOFF_MS = 1000;
const MAX_RETRY_BACKOFF_MS = 15 * 60 * 1000;

export class Relayer {
  private readonly log = createLogger('aztec-relay:relayer');
  private readonly pending = new Map<Hex, TrackedRequest>();
  private readonly unsettled = new Map<Hex, UnsettledRequest>();
  private readonly latencyTips = new Map<Hex, TrackedRequest>();
  private proofJob?: string;
  private proofStartedAt?: bigint;
  private readonly loop: RunningPromise;
  private readonly inFlight: InFlightTx[] = [];
  private scanned?: L2BlockId;
  private provenBlockNumber?: number;
  private claimBaseFeeCache?: { value: bigint; refreshAt: number };
  private l1Context?: {
    executor: Address;
    rollup: Address;
    outbox: Address;
    claimWindow: bigint;
    domain: MessageDomain;
    debitSelector: FunctionSelector;
  };

  constructor(private readonly config: RelayerConfig) {
    this.loop = new RunningPromise(() => this.runOnce(), this.log, config.pollIntervalMs ?? 1000);
    for (const record of loadState(config.statePath)) {
      this.#store(computeRequestId(record.request), record);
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
      await this.#execute();
      await this.#refund().catch(err => this.log.warn(`Cannot refund now: ${String(err)}`));
    } finally {
      // The poll ends when each of its txs is in a block or dead, so the next poll starts from the nonce of the chain.
      await this.#endPoll();
    }
    await this.#dropStale();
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
      const [executor, rollup, outbox, rollupVersion, claimWindow] = await Promise.all([
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'EXECUTOR' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'ROLLUP' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'OUTBOX' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'VERSION' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'CLAIM_WINDOW' }),
      ]);
      const debit = RelayLedgerContract.artifact.nonDispatchPublicFunctions.find(fn => fn.name === '_request_relay')!;
      this.l1Context = {
        executor,
        rollup,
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
    const { proposed, proven, finalized } = await node.getChainTips();
    if (proven.block.number !== this.provenBlockNumber) {
      this.provenBlockNumber = proven.block.number;
      const now = Date.now();
      for (const tracked of this.pending.values()) {
        tracked.dueAt = now;
        tracked.failedTries = 0;
      }
      for (const { id, blockNumber } of [...this.latencyTips.values()]) {
        if (blockNumber <= proven.block.number) {
          this.latencyTips.delete(id);
        }
      }
    }
    // Older requests are skipped at startup: the node drops the payload of a tx once the tx is finalized.
    this.scanned ??= finalized.block;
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
      const unsettled = this.unsettled.get(id);
      // After its block is dropped, a request can come back in another tx. The claim needs the witness of that tx.
      if (unsettled) {
        unsettled.l2TxHash = txHash;
      } else {
        this.#store(id, { request, l2TxHash: txHash });
      }
      this.pending.set(id, tracked);
      this.log.info(`Discovered relay request ${id}`);
    }
    this.#save();
  }

  // Proves the epoch of the oldest unproven latency tip when the sum of that epoch's latency tips pays for the proof.
  async #prove(): Promise<void> {
    const { node, l1, prover, minRelayProfit = 0n } = this.config;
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
    const refundCost = gasCost(MAX_SETTLEMENT_GAS, quote.baseFee, quote);
    const covered = unproven.filter(
      ({ id, request, blockNumber }) =>
        blockNumber <= lastBlock &&
        request.latencyDeadline >= timestamp + prover.provingSeconds &&
        this.#covers(`The latency tip of relay request ${id}`, request.latencyTip, refundCost + minRelayProfit, quote),
    );
    if (covered.length === 0) {
      return;
    }
    const reward = covered.reduce((sum, { request }) => sum + request.latencyTip, 0n);
    const count = BigInt(checkpoints.length);
    const gas = PROOF_BASE_GAS + PROOF_GAS_PER_CHECKPOINT * count + MAX_SETTLEMENT_GAS * BigInt(covered.length);
    const cost = gasCost(gas, quote.baseFee, quote);
    const what = `The proof of epoch ${epochNumber} through checkpoint ${last.checkpointNumber}`;
    if (!this.#covers(what, reward - prover.provingCostPerCheckpoint * count, cost, quote)) {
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
      if (
        !this.#covers(`A unit of gas of relay request ${id}`, request.maxAztecPerGas, quote.fees.maxFeePerGas, quote) ||
        !this.#covers(
          `The priority fee per gas of relay request ${id}`,
          request.maxPriorityAztecPerGas,
          quote.fees.maxPriorityFeePerGas,
          quote,
        )
      ) {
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
        if (this.unsettled.get(id)?.l1TxHash) {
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
    const { node, l1, submitter, oxide, minRelayProfit = 0n } = this.config;
    const { executor } = await this.#context();
    const { id, request, params } = tracked;

    let preconditionWitness: OutboxWitness | undefined;
    if (params.preconditionMessage !== undefined) {
      // The call consumes a precondition message, so it waits for the proof of the tx that sent the message.
      // Without a `preconditionMessageTx`, that is the request's own tx.
      const messageTx = params.preconditionMessageTx ?? tracked.txHash;
      const witness = await node.getL2ToL1MembershipWitness(messageTx, Fr.fromHexString(params.preconditionMessage));
      if (!witness) {
        return false;
      }
      preconditionWitness = toOutboxWitness(witness);
      if (oxide?.isWithdrawal(params)) {
        try {
          preconditionWitness = await oxide.addFinalizationSignature(params, messageTx, preconditionWitness);
        } catch (err) {
          this.log.warn(`The Oxide finalization signature of relay request ${id} cannot be added now: ${String(err)}`);
          return false;
        }
      }
    }
    const call = {
      address: executor,
      abi: RelayExecutorAbi,
      functionName: 'execute',
      args: [toRelayCall(request, params.args, preconditionWitness)],
    } as const;
    // The estimate runs at the gas cap of the relayer's transactions. A node's default is above it.
    const gas = await l1.estimateContractGas({ ...call, account: submitter.address, gas: MAX_TX_GAS, ...quote.fees });
    const requestWitness =
      request.latencyTip > 0n ? await node.getL2ToL1MembershipWitness(tracked.txHash, tracked.leaf) : undefined;
    const earned =
      requestWitness !== undefined && (await this.#earnedLatencyTip(request, toOutboxWitness(requestWitness)));
    // The relayer pays for its later claim, which also settles a latency tip. If it earned the tip, the tip pays.
    const claimCost = gasCost(earned ? 0n : settlementGas(request), await this.#claimBaseFee(), quote);
    if (!this.#covers(`The relay tip of relay request ${id}`, request.relayTip, claimCost + minRelayProfit, quote)) {
      return false;
    }
    const tx = { to: executor, data: encodeFunctionData(call), gas: withBuffer(gas), ...quote.fees };
    if (!(await this.#passesScreening(tracked, tx))) {
      return false;
    }
    // The hash is on disk before the tx can land, so a stop or a crash keeps it. A tx that lands leaves the hash
    // to the next `#resolve`. A tx that does not deletes it, and the request stays in `pending`.
    const unsettled = this.unsettled.get(id)!;
    const setL1TxHash = (l1TxHash?: Hex) => {
      unsettled.l1TxHash = l1TxHash;
      this.#save();
    };
    try {
      await this.#send(
        tx,
        {
          onSigned: setL1TxHash,
          onSuccess: () => {
            this.pending.delete(id);
            this.log.info(`Executed relay request ${id}`);
          },
          onFailure: setL1TxHash,
        },
        tracked,
      );
    } catch (err) {
      // The tx did not go out.
      setL1TxHash();
      throw err;
    }
    return true;
  }

  async #passesScreening({ id, request }: TrackedRequest, tx: L1Tx): Promise<boolean> {
    let sanctioned: Address | undefined;
    try {
      sanctioned = await this.config.screener?.findSanctioned(request.target, tx);
    } catch (err) {
      this.log.warn(`Relay request ${id} cannot be screened now: ${String(err)}`);
      return false;
    }
    if (sanctioned) {
      this.pending.delete(id);
      this.log.warn(`Relay request ${id} is dropped: sanctions screening rejects ${sanctioned}`);
      return false;
    }
    return true;
  }

  // An entry with an `l1TxHash` is unconfirmed until this sees the tx succeed: on the poll after the tx, or after a
  // restart.
  async #resolve(): Promise<void> {
    const unresolved = [...this.unsettled.values()].filter(({ l1TxHash, confirmed }) => l1TxHash && !confirmed);
    if (unresolved.length === 0) {
      return;
    }
    const { l1 } = this.config;
    const { claimWindow } = await this.#context();
    const { timestamp } = await l1.getBlock();
    for (const entry of unresolved) {
      let mined: TransactionReceipt | undefined;
      try {
        mined = await l1.getTransactionReceipt({ hash: entry.l1TxHash! });
      } catch (err) {
        if (!(err instanceof TransactionReceiptNotFoundError)) {
          throw err;
        }
      }
      // Past its deadline, a tx that is not mined cannot land: the executor rejects the call. A node can report a
      // mined tx late, so an entry whose tx is not mined waits out the claim window.
      if (mined?.status === 'success' && isAddressEqual(mined.from, this.config.submitter.address)) {
        entry.confirmed = true;
        this.pending.delete(entry.id);
        this.log.info(`Relay request ${entry.id} ran in L1 transaction ${entry.l1TxHash}`);
      } else if (mined || lastDeadline(entry.request) + claimWindow < timestamp) {
        this.log.warn(`Relay request ${entry.id} did not run in L1 transaction ${entry.l1TxHash}`);
        entry.l1TxHash = undefined;
        this.#save();
      }
    }
  }

  async #claim(): Promise<void> {
    const confirmed = [...this.unsettled.values()].filter(entry => entry.confirmed);
    if (confirmed.length === 0) {
      return;
    }
    const { claimWindow } = await this.#context();
    const { timestamp } = await this.config.l1.getBlock();
    const isClosing = ({ request }: UnsettledRequest) =>
      lastDeadline(request) + claimWindow <= timestamp + CLAIM_MARGIN;
    const due = (await this.#isGasCheap()) ? confirmed : confirmed.filter(isClosing);
    const claims: Settlement[] = [];
    for (const entry of due) {
      const { id, request } = entry;
      try {
        const outbox = await this.#witnessOrDrop(entry);
        if (outbox) {
          claims.push({ id, request, outbox });
        }
      } catch (err) {
        this.log.warn(`Cannot read the witness of relay request ${id} now: ${String(err)}`);
      }
    }
    await this.#settle('claim', claims);
  }

  async #refund(): Promise<void> {
    if (this.unsettled.size === 0) {
      return;
    }
    const { l1, submitter, minRelayProfit = 0n } = this.config;
    const { executor, claimWindow } = await this.#context();
    const { timestamp } = await l1.getBlock();
    const now = Date.now();
    const due = [...this.unsettled.values()].filter(
      ({ l1TxHash, confirmed, refundableAt, dueAt }) =>
        !l1TxHash && !confirmed && refundableAt < timestamp && dueAt <= now,
    );
    if (due.length === 0 || !(await this.#isGasCheap())) {
      return;
    }
    const [quote, claimBaseFee] = await Promise.all([this.#quote(), this.#claimBaseFee()]);
    const refunds: Settlement[] = [];
    for (const entry of due) {
      const { id, request } = entry;
      entry.dueAt = now + backoffMs(++entry.failedTries);
      const cost = gasCost(settlementGas(request), claimBaseFee, quote) + minRelayProfit;
      const pays = (tip: bigint) => this.#covers(`The refund of relay request ${id}`, tip, cost, quote);
      if (!pays(request.relayTip + request.latencyTip)) {
        continue;
      }
      try {
        const [ranBy] = await l1.readContract({
          address: executor,
          abi: RelayExecutorAbi,
          functionName: 'receipts',
          args: [id],
        });
        if (isAddressEqual(ranBy, submitter.address)) {
          entry.confirmed = true;
          continue;
        }
        if (!isAddressEqual(ranBy, zeroAddress)) {
          entry.refundableAt = lastDeadline(request) + claimWindow;
          if (entry.refundableAt >= timestamp) {
            continue;
          }
        }
        const outbox = await this.#witnessOrDrop(entry);
        if (outbox && (pays(request.relayTip) || (await this.#earnedLatencyTip(request, outbox)))) {
          refunds.push({ id, request, outbox });
        }
      } catch (err) {
        this.log.warn(`Relay request ${id} cannot be refunded now: ${String(err)}`);
      }
    }
    await this.#settle('refund', refunds);
  }

  async #settle(functionName: 'claim' | 'refund', settlements: Settlement[]): Promise<void> {
    const { l1, submitter, vault } = this.config;
    // The estimate fails above the gas cap, so no tx goes out with less gas than it needs.
    const call = {
      address: vault,
      abi: RelayVaultAbi,
      functionName,
      account: submitter.address,
      gas: MAX_TX_GAS,
    } as const;
    const ids: Hex[] = [];
    const batch: Omit<Settlement, 'id'>[] = [];
    for (const { id, request, outbox } of settlements) {
      try {
        // One request that reverts must not block the others. It stays for a later poll.
        await l1.simulateContract({ ...call, args: [[{ request, outbox }]] });
      } catch (err) {
        this.log.warn(`The ${functionName} of relay request ${id} fails now: ${String(err)}`);
        continue;
      }
      ids.push(id);
      batch.push({ request, outbox });
      if (batch.length === MAX_SETTLEMENTS_PER_TX) {
        break;
      }
    }
    if (batch.length === 0) {
      return;
    }
    const [gas, fees] = await Promise.all([
      l1.estimateContractGas({ ...call, args: [batch] }),
      l1.estimateFeesPerGas(),
    ]);
    const data = encodeFunctionData({ ...call, args: [batch] });
    await this.#send(
      { to: vault, data, gas: withBuffer(gas), ...fees },
      {
        onSuccess: () => {
          this.#drop(ids);
          this.log.info(`The ${functionName} of ${ids.length} relay requests landed`);
        },
      },
    );
  }

  async #dropStale(): Promise<void> {
    if (this.unsettled.size === 0) {
      return;
    }
    const { timestamp } = await this.config.l1.getBlock();
    const stale = [...this.unsettled.values()]
      .filter(({ request }) => lastDeadline(request) + MAX_SETTLEMENT_DELAY < timestamp)
      .map(({ id }) => id);
    if (stale.length > 0) {
      this.#drop(stale);
      this.log.warn(`Dropped relay requests still unsettled a week after their last deadline: ${stale.join(', ')}`);
    }
  }

  async #witnessOrDrop({ id, l2TxHash, confirmed }: UnsettledRequest): Promise<OutboxWitness | undefined> {
    const { node, l1 } = this.config;
    const { outbox, domain } = await this.#context();
    const witness = await node.getL2ToL1MembershipWitness(l2TxHash, requestMessageLeaf(id, domain));
    if (!witness) {
      return undefined;
    }
    const consumed = await l1.readContract({
      address: outbox,
      abi: OUTBOX_ABI,
      functionName: 'hasMessageBeenConsumedAtEpoch',
      args: [BigInt(witness.epochNumber), getL2ToL1MessageLeafId(witness)],
    });
    if (consumed) {
      this.#drop([id]);
      if (confirmed) {
        this.log.warn(`Relay request ${id}, which this relayer ran, was already claimed or refunded`);
      } else {
        this.log.info(`Relay request ${id} was already claimed or refunded`);
      }
      return undefined;
    }
    return toOutboxWitness(witness);
  }

  async #earnedLatencyTip(request: RelayRequest, outbox: OutboxWitness): Promise<boolean> {
    const { l1, submitter, vault } = this.config;
    const prover = await l1.readContract({
      address: vault,
      abi: RelayVaultAbi,
      functionName: 'latencyTipProver',
      args: [request, outbox],
    });
    return isAddressEqual(prover, submitter.address);
  }

  async #isGasCheap(): Promise<boolean> {
    const next = await this.config.l1.getBlock({ blockTag: 'pending' });
    try {
      return (next.baseFeePerGas ?? 0n) <= (await this.#claimBaseFee());
    } catch (err) {
      this.log.warn(`Cannot read the claim base fee now, so L1 gas does not count as cheap: ${String(err)}`);
      return false;
    }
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

  async #claimBaseFee(): Promise<bigint> {
    if (this.claimBaseFeeCache === undefined || Date.now() >= this.claimBaseFeeCache.refreshAt) {
      const value = await claimBaseFee(this.config.l1);
      this.claimBaseFeeCache = { value, refreshAt: Date.now() + CLAIM_BASE_FEE_REFRESH_MS };
      this.log.verbose(`The claim base fee is ${value} wei`);
    }
    return this.claimBaseFeeCache.value;
  }

  #save(): void {
    saveState(this.config.statePath, [...this.unsettled.values()]);
  }

  #store(id: Hex, record: RequestRecord): void {
    this.unsettled.set(id, {
      ...record,
      id,
      confirmed: false,
      refundableAt: lastDeadline(record.request),
      dueAt: 0,
      failedTries: 0,
    });
  }

  #drop(ids: Hex[]): void {
    for (const id of ids) {
      this.unsettled.delete(id);
      this.pending.delete(id);
    }
    this.#save();
  }

  #covers(what: string, payment: bigint, cost: bigint, quote: Quote): boolean {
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

function settlementGas(request: RelayRequest): bigint {
  return request.latencyTip > 0n ? MAX_SETTLEMENT_GAS : CLAIM_GAS_ALLOWANCE;
}

function gasCost(gas: bigint, baseFee: bigint, quote: Quote): bigint {
  return gas * (baseFee + quote.fees.maxPriorityFeePerGas);
}

function withBuffer(gas: bigint): bigint {
  const buffered = (gas * GAS_LIMIT_BUFFER_PERCENT) / 100n;
  return buffered < MAX_TX_GAS ? buffered : MAX_TX_GAS;
}
