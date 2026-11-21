import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec-labs/aztec.js/events';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { L2BlockId } from '@aztec-labs/stdlib/block';
import { getL2ToL1MessageLeafId } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { RelayExecutorAbi, RelayVaultAbi } from '@aztec-relay/l1-contracts';
import { RelayLedgerContract } from '@aztec-relay/noir-contracts.js/RelayLedger';
import {
  type MessageDomain,
  type ReceiptWitness,
  type RelayRequest,
  type RelayRequestParams,
  computeRequestId,
  decodeRelayRequests,
  feeAssetToEth,
  gasPayment,
  outboxSuffix,
  receiptLeaf,
  requestMessageLeaf,
  toOutboxWitness,
  toRelayRequest,
} from '@aztec-relay/relay-lib';

import {
  type Account,
  type Address,
  type Chain,
  type Client,
  type Hex,
  type PublicActions,
  type RpcSchema,
  type TransactionReceipt,
  type Transport,
  type WalletActions,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
} from 'viem';

export type RelayerL1Client = Client<
  Transport,
  Chain,
  Account,
  RpcSchema | undefined,
  PublicActions<Transport, Chain> & WalletActions<Chain, Account>
>;

export interface RelayerConfig {
  node: AztecNode;
  l1: RelayerL1Client;
  ledger: AztecAddress;
  vault: Address;
  pollIntervalMs?: number;
}

interface TrackedRequest {
  id: Hex;
  request: RelayRequest;
  params: RelayRequestParams;
  txHash: TxHash;
  blockNumber: number;
  leaf: Fr;
}

interface Quote {
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  baseFee: bigint;
  ethPerFeeAsset: bigint;
}

const ROLLUP_ABI = parseAbi(['function getEthPerFeeAsset() view returns (uint256)']);
const OUTBOX_ABI = parseAbi([
  'function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) view returns (bool)',
]);
const GAS_LIMIT_BUFFER_PERCENT = 120n;
// What a later `claim` of one request can cost: about 88k gas, plus three storage slots that may be new.
const CLAIM_GAS_ALLOWANCE = 150_000n;

export class Relayer {
  private readonly log = createLogger('aztec-relay:relayer');
  private readonly pending = new Map<Hex, TrackedRequest>();
  private readonly executed = new Map<Hex, TrackedRequest & { receipt: ReceiptWitness }>();
  private readonly loop: RunningPromise;
  private scanned?: L2BlockId;
  private l1Context?: {
    executor: Address;
    rollup: Address;
    outbox: Address;
    domain: MessageDomain;
    debitSelector: FunctionSelector;
  };

  constructor(private readonly config: RelayerConfig) {
    this.loop = new RunningPromise(() => this.runOnce(), this.log, config.pollIntervalMs ?? 1000);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  async runOnce(): Promise<void> {
    await this.#sync();
    await this.#execute();
    await this.#claim();
  }

  async #context() {
    if (!this.l1Context) {
      const { l1, vault, ledger } = this.config;
      const [executor, outbox, rollupVersion] = await Promise.all([
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'EXECUTOR' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'OUTBOX' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'VERSION' }),
      ]);
      const rollup = await l1.readContract({ address: executor, abi: RelayExecutorAbi, functionName: 'ROLLUP' });
      const debit = RelayLedgerContract.artifact.nonDispatchPublicFunctions.find(fn => fn.name === '_request_relay')!;
      this.l1Context = {
        executor,
        rollup,
        outbox,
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
    // Older requests are skipped at startup: the node drops the payload of a tx once the tx is finalized.
    this.scanned ??= proven.block;
    // A block that is not proven can still be replaced. If the last scanned block was replaced, the scan starts
    // again from the proven tip.
    if (this.scanned.number > proven.block.number) {
      const block = await node.getBlockData(this.scanned.number);
      if (block?.blockHash.toString() !== this.scanned.hash) {
        this.log.warn(`Block ${this.scanned.number} was replaced, so the scan restarts from the proven tip`);
        // The scan finds again the requests that are still in the chain.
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
    const { node, ledger } = this.config;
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
      const executed = this.executed.get(id);
      if (executed) {
        // After its block is dropped, a request can come back in another tx. The claim needs the witness of that tx.
        executed.txHash = txHash;
        executed.blockNumber = effect.l2BlockNumber;
      } else {
        this.pending.set(id, { id, request, params, txHash, blockNumber: effect.l2BlockNumber, leaf });
        this.log.info(`Discovered relay request ${id}`);
      }
    }
  }

  async #execute(): Promise<void> {
    if (this.pending.size === 0) {
      return;
    }
    const { timestamp } = await this.config.l1.getBlock();
    for (const tracked of [...this.pending.values()]) {
      if (tracked.request.deadline < timestamp) {
        this.pending.delete(tracked.id);
        this.log.info(`Relay request ${tracked.id} expired`);
        continue;
      }
      try {
        await this.#executeOne(tracked);
      } catch (err) {
        this.log.warn(`Relay request ${tracked.id} cannot run now: ${String(err)}`);
      }
    }
  }

  async #executeOne(tracked: TrackedRequest): Promise<void> {
    const { node, l1, vault } = this.config;
    const { executor } = await this.#context();
    const { id, request, params } = tracked;

    const requestWitness = await node.getL2ToL1MembershipWitness(tracked.txHash, tracked.leaf);
    let suffix: Hex = '0x';
    if (params.preconditionMessage !== undefined) {
      // The call consumes a precondition message, so it waits for the proof of the tx that sent the message.
      // Without a `preconditionMessageTx`, that is the request's own tx.
      const witness = await node.getL2ToL1MembershipWitness(
        params.preconditionMessageTx ?? tracked.txHash,
        Fr.fromHexString(params.preconditionMessage),
      );
      if (!witness) {
        return;
      }
      suffix = outboxSuffix(params.calldata, toOutboxWitness(witness));
    }
    // One quote prices the payment and the cost. A simulation without fees runs with a base fee of zero on some
    // nodes, and then prices the gas at zero.
    const quote = await this.#quote();
    const sender = { account: l1.account, ...quote.fees };

    if (requestWitness) {
      const execution = { request, prefix: params.calldata, suffix, outbox: toOutboxWitness(requestWitness) };
      const call = {
        address: vault,
        abi: RelayVaultAbi,
        functionName: 'executeAndClaim',
        args: [[execution]],
      } as const;
      const { result: payment } = await l1.simulateContract({ ...call, ...sender });
      const gas = await l1.estimateContractGas({ ...call, ...sender });
      if (this.#covers(id, payment, gas, quote)) {
        await this.#send(await l1.writeContract({ ...call, ...sender, gas: (gas * GAS_LIMIT_BUFFER_PERCENT) / 100n }));
        this.pending.delete(id);
        this.log.info(`Executed and claimed relay request ${id} for ${payment} AZTEC wei`);
      }
      return;
    }

    const relayCall = {
      requestId: id,
      target: request.target,
      prefix: params.calldata,
      suffix,
      gasLimit: request.gas,
      deadline: request.deadline,
    };
    const call = {
      address: executor,
      abi: RelayExecutorAbi,
      functionName: 'executeBatch',
      args: [[relayCall]],
    } as const;
    const { result } = await l1.simulateContract({ ...call, ...sender });
    const gas = await l1.estimateContractGas({ ...call, ...sender });
    const payment = gasPayment(request, result[1][0], quote.baseFee, quote.ethPerFeeAsset) + request.tip;
    if (!this.#covers(id, payment, gas + CLAIM_GAS_ALLOWANCE, quote)) {
      return;
    }
    const { logs } = await this.#send(
      await l1.writeContract({ ...call, ...sender, gas: (gas * GAS_LIMIT_BUFFER_PERCENT) / 100n }),
    );

    // The target can emit logs that look like the executor's, and it can call the executor itself. Only the
    // executor's batch for this account is the receipt, and its root is the leaf of the one call.
    const own = logs.filter(log => isAddressEqual(log.address, executor));
    const root = parseEventLogs({ abi: RelayExecutorAbi, eventName: 'BatchExecuted', logs: own }).find(log =>
      isAddressEqual(log.args.relayer, l1.account.address),
    )?.args.receiptsRoot;
    const gasUsed = parseEventLogs({ abi: RelayExecutorAbi, eventName: 'CallExecuted', logs: own })
      .map(log => log.args.gasUsed)
      .find(used => receiptLeaf(id, request.target, request.calldataHash, request.gas, used) === root);
    this.pending.delete(id);
    if (root === undefined || gasUsed === undefined) {
      throw new Error(`The transaction that ran relay request ${id} has no receipt for it`);
    }
    this.executed.set(id, { ...tracked, receipt: { receiptsRoot: root, gasUsed, leafIndex: 0n, path: [] } });
    this.log.info(`Executed relay request ${id}`);
  }

  async #claim(): Promise<void> {
    const { node, l1, vault } = this.config;
    const { outbox } = await this.#context();
    const call = { address: vault, abi: RelayVaultAbi, functionName: 'claim' } as const;
    const ids: Hex[] = [];
    const claims = [];
    for (const { id, request, txHash, leaf, receipt } of this.executed.values()) {
      const witness = await node.getL2ToL1MembershipWitness(txHash, leaf);
      if (!witness) {
        continue;
      }
      const consumed = await l1.readContract({
        address: outbox,
        abi: OUTBOX_ABI,
        functionName: 'hasMessageBeenConsumedAtEpoch',
        args: [BigInt(witness.epochNumber), getL2ToL1MessageLeafId(witness)],
      });
      if (consumed) {
        this.executed.delete(id);
        this.log.warn(`Relay request ${id} was refunded before its claim`);
        continue;
      }
      const claim = { request, outbox: toOutboxWitness(witness), receipt };
      try {
        // One claim that reverts must not block the others. It stays for the next poll.
        await l1.simulateContract({ ...call, args: [[claim]], account: l1.account });
      } catch (err) {
        this.log.warn(`Relay request ${id} cannot be claimed now: ${String(err)}`);
        continue;
      }
      ids.push(id);
      claims.push(claim);
    }
    if (claims.length === 0) {
      return;
    }
    await this.#send(await l1.writeContract({ ...call, args: [claims] }));
    for (const id of ids) {
      this.executed.delete(id);
    }
    this.log.info(`Claimed ${claims.length} relay requests`);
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

  #covers(id: Hex, payment: bigint, gas: bigint, quote: Quote): boolean {
    const cost = gas * (quote.baseFee + quote.fees.maxPriorityFeePerGas);
    const paymentInEth = feeAssetToEth(payment, quote.ethPerFeeAsset);
    if (paymentInEth < cost) {
      this.log.debug(`Relay request ${id} pays ${paymentInEth} wei, below its cost of ${cost} wei`);
    }
    return paymentInEth >= cost;
  }

  async #send(hash: Hex): Promise<TransactionReceipt> {
    const receipt = await this.config.l1.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      throw new Error(`L1 transaction ${hash} reverted`);
    }
    return receipt;
  }
}
