import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec-labs/aztec.js/events';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { RelayExecutorAbi, RelayVaultAbi } from '@aztec-relay/l1-contracts';
import { RelayLedgerContract } from '@aztec-relay/noir-contracts.js/RelayLedger';
import {
  type MessageDomain,
  type ReceiptWitness,
  type RelayPayload,
  computeRequestId,
  decodeRelayPayloads,
  feeAssetToEth,
  gasPayment,
  outboxSuffix,
  requestMessageLeaf,
  toOutboxWitness,
} from '@aztec-relay/relay-lib';

import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicActions,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
  parseAbi,
  parseEventLogs,
} from 'viem';

export type RelayerL1Client = WalletClient<Transport, Chain, Account> & PublicActions<Transport, Chain, Account>;

export interface RelayerConfig {
  node: AztecNode;
  l1: RelayerL1Client;
  ledger: AztecAddress;
  vault: Address;
  // The first L2 block to scan. Defaults to the block after the proven tip.
  startBlock?: number;
  pollIntervalMs?: number;
  logger?: Logger;
}

interface TrackedRequest {
  id: Hex;
  payload: RelayPayload;
  txHash: TxHash;
  // The Outbox leaf of the request message.
  leaf: Fr;
  receipt?: ReceiptWitness;
}

const ROLLUP_ABI = parseAbi(['function getEthPerFeeAsset() view returns (uint256)']);
const GAS_LIMIT_BUFFER_PERCENT = 120n;

export class Relayer {
  private readonly log: Logger;
  private readonly pending = new Map<Hex, TrackedRequest>();
  private readonly executed = new Map<Hex, TrackedRequest>();
  private nextBlock?: number;
  private l1Context?: { executor: Address; rollup: Address; domain: MessageDomain; debitSelector: FunctionSelector };
  private loop?: Promise<void>;
  private wake?: () => void;
  private running = false;

  constructor(private readonly config: RelayerConfig) {
    this.log = config.logger ?? createLogger('aztec-relay:relayer');
    this.nextBlock = config.startBlock;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        try {
          await this.runOnce();
        } catch (err) {
          this.log.error(`Relayer poll failed: ${String(err)}`);
        }
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, this.config.pollIntervalMs ?? 1000);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
  }

  async runOnce(): Promise<void> {
    await this.#sync();
    await this.#execute();
    await this.#claim();
  }

  async #context() {
    if (!this.l1Context) {
      const { l1, vault, ledger } = this.config;
      const [executor, rollupVersion] = await Promise.all([
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'EXECUTOR' }),
        l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'VERSION' }),
      ]);
      const rollup = await l1.readContract({ address: executor, abi: RelayExecutorAbi, functionName: 'ROLLUP' });
      const debit = RelayLedgerContract.artifact.nonDispatchPublicFunctions.find(fn => fn.name === '_request_relay')!;
      this.l1Context = {
        executor,
        rollup,
        domain: { ledger, vault, rollupVersion, chainId: BigInt(l1.chain.id) },
        debitSelector: await FunctionSelector.fromNameAndParameters(debit.name, debit.parameters),
      };
    }
    return this.l1Context;
  }

  // Reads the `RelayRequested` markers of the checkpointed blocks, and keeps the requests of each marked tx.
  async #sync(): Promise<void> {
    const { node, ledger } = this.config;
    const tip = await node.getBlockNumber('checkpointed');
    this.nextBlock ??= (await node.getBlockNumber('proven')) + 1;
    if (tip < this.nextBlock) {
      return;
    }
    const seen = new Set<string>();
    let afterEvent: EventCursor | undefined;
    do {
      const { events, nextCursor } = await getPublicEvents(node, RelayLedgerContract.events.RelayRequested, {
        contractAddress: ledger,
        fromBlock: BlockNumber(this.nextBlock),
        toBlock: BlockNumber(tip + 1),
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
    this.nextBlock = tip + 1;
  }

  async #track(txHash: TxHash): Promise<void> {
    const { node, ledger } = this.config;
    const { domain, debitSelector } = await this.#context();
    const [tx, effect] = await Promise.all([node.getTxByHash(txHash), node.getTxEffect(txHash)]);
    if (!tx || !effect) {
      this.log.warn(`The node no longer holds tx ${txHash.toString()}, so its relay requests are lost`);
      return;
    }
    for (const payload of decodeRelayPayloads(tx, ledger, debitSelector)) {
      const id = computeRequestId(payload.request);
      const leaf = requestMessageLeaf(id, domain);
      if (!effect.data.l2ToL1Msgs.some(message => message.equals(leaf))) {
        this.log.warn(`Tx ${txHash.toString()} carries a relay payload without its request message`);
        continue;
      }
      if (!this.executed.has(id)) {
        this.pending.set(id, { id, payload, txHash, leaf });
        this.log.info(`Discovered relay request ${id}`);
      }
    }
  }

  async #execute(): Promise<void> {
    const { timestamp } = await this.config.l1.getBlock();
    for (const tracked of [...this.pending.values()]) {
      if (tracked.payload.request.deadline < timestamp) {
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
    const { request, calldata, outboxMessage } = tracked.payload;

    // A simulation without fees runs with a base fee of zero on some nodes, and then prices the gas at zero.
    const fees = await l1.estimateFeesPerGas();
    const requestWitness = await node.getL2ToL1MembershipWitness(tracked.txHash, tracked.leaf);
    let suffix: Hex = '0x';
    if (BigInt(outboxMessage) !== 0n) {
      // The call consumes an Outbox message of the request's own tx, so it waits for the proof.
      const witness = await node.getL2ToL1MembershipWitness(tracked.txHash, Fr.fromHexString(outboxMessage));
      if (!witness) {
        return;
      }
      suffix = outboxSuffix(calldata, toOutboxWitness(witness));
    }

    if (requestWitness) {
      const item = { request, prefix: calldata, suffix, outbox: toOutboxWitness(requestWitness) };
      const call = { address: vault, abi: RelayVaultAbi, functionName: 'executeAndClaim', args: [[item]] } as const;
      const { result: payment } = await l1.simulateContract({ ...call, ...fees, account: l1.account });
      const gas = await l1.estimateContractGas({ ...call, ...fees, account: l1.account });
      if (!(await this.#covers(tracked.id, payment, gas))) {
        return;
      }
      await this.#send(await l1.writeContract({ ...call, ...fees, gas: (gas * GAS_LIMIT_BUFFER_PERCENT) / 100n }));
      this.pending.delete(tracked.id);
      this.log.info(`Executed and claimed relay request ${tracked.id} for ${payment} AZTEC wei`);
      return;
    }

    const relayCall = {
      requestId: tracked.id,
      target: request.target,
      prefix: calldata,
      suffix,
      gasLimit: request.gas,
    };
    const call = {
      address: executor,
      abi: RelayExecutorAbi,
      functionName: 'executeBatch',
      args: [[relayCall]],
    } as const;
    const { result } = await l1.simulateContract({ ...call, ...fees, account: l1.account });
    const gas = await l1.estimateContractGas({ ...call, ...fees, account: l1.account });
    const { baseFee, ethPerFeeAsset } = await this.#price();
    const payment = gasPayment(request, result[1][0], baseFee, ethPerFeeAsset) + request.tip;
    if (!(await this.#covers(tracked.id, payment, gas))) {
      return;
    }
    const receipt = await this.#send(
      await l1.writeContract({ ...call, ...fees, gas: (gas * GAS_LIMIT_BUFFER_PERCENT) / 100n }),
    );
    const [batch] = parseEventLogs({ abi: RelayExecutorAbi, eventName: 'BatchExecuted', logs: receipt.logs });
    const [executed] = parseEventLogs({ abi: RelayExecutorAbi, eventName: 'CallExecuted', logs: receipt.logs });
    tracked.receipt = {
      receiptsRoot: batch.args.receiptsRoot,
      gasLimit: request.gas,
      gasUsed: executed.args.gasUsed,
      leafIndex: 0n,
      path: [],
    };
    this.pending.delete(tracked.id);
    this.executed.set(tracked.id, tracked);
    this.log.info(`Executed relay request ${tracked.id}`);
  }

  // Puts every executed request that a proof covers into one claim.
  async #claim(): Promise<void> {
    const { node, l1, vault } = this.config;
    const claimable: TrackedRequest[] = [];
    const items = [];
    for (const tracked of this.executed.values()) {
      const witness = await node.getL2ToL1MembershipWitness(tracked.txHash, tracked.leaf);
      if (witness) {
        claimable.push(tracked);
        items.push({ request: tracked.payload.request, outbox: toOutboxWitness(witness), receipt: tracked.receipt! });
      }
    }
    if (items.length === 0) {
      return;
    }
    const call = {
      address: vault,
      abi: RelayVaultAbi,
      functionName: 'claim',
      args: [l1.account.address, items],
    } as const;
    const { result: payment } = await l1.simulateContract({ ...call, account: l1.account });
    await this.#send(await l1.writeContract(call));
    for (const tracked of claimable) {
      this.executed.delete(tracked.id);
    }
    this.log.info(`Claimed ${items.length} relay requests for ${payment} AZTEC wei`);
  }

  async #price(): Promise<{ baseFee: bigint; ethPerFeeAsset: bigint }> {
    const { l1 } = this.config;
    const { rollup } = await this.#context();
    const [block, ethPerFeeAsset] = await Promise.all([
      l1.getBlock({ blockTag: 'pending' }),
      l1.readContract({ address: rollup, abi: ROLLUP_ABI, functionName: 'getEthPerFeeAsset' }),
    ]);
    return { baseFee: block.baseFeePerGas ?? 0n, ethPerFeeAsset };
  }

  // Whether a payment in AZTEC covers the L1 cost of the transaction that earns it.
  async #covers(id: Hex, payment: bigint, gas: bigint): Promise<boolean> {
    const [{ baseFee, ethPerFeeAsset }, priorityFee] = await Promise.all([
      this.#price(),
      this.config.l1.estimateMaxPriorityFeePerGas(),
    ]);
    const cost = gas * (baseFee + priorityFee);
    const paymentInEth = feeAssetToEth(payment, ethPerFeeAsset);
    if (paymentInEth < cost) {
      this.log.debug(`Relay request ${id} pays ${paymentInEth} wei, below its cost of ${cost} wei`);
      return false;
    }
    return true;
  }

  async #send(hash: Hex): Promise<TransactionReceipt> {
    const receipt = await this.config.l1.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      throw new Error(`L1 transaction ${hash} reverted`);
    }
    return receipt;
  }
}
