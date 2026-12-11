import { createLogger } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';

import {
  type Address,
  BaseError,
  type Chain,
  type Client,
  type Hex,
  InternalRpcError,
  type PublicClient,
  RpcRequestError,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  type TransactionSerializable,
  type Transport,
  createClient,
  http,
  keccak256,
} from 'viem';
import { sendRawTransaction } from 'viem/actions';

export interface TransactionAccount {
  readonly address: Address;
  signTransaction(transaction: TransactionSerializable): Promise<Hex>;
}

export interface L1Tx {
  to: Address;
  data: Hex;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface SentL1Tx {
  hash: Hex;
  // Resolves with the receipt when the tx is in a block, reverted or not, and with `undefined` when it can no longer
  // land. Rejects when its outcome is unknown.
  receipt: Promise<TransactionReceipt | undefined>;
}

const RECEIPT_READS = 60;
// A node can drop a tx from its pool, so the public route sends a waiting tx again after this many polls.
const REBROADCAST_POLLS = 60;

export abstract class Submitter {
  protected readonly log = createLogger('aztec-relay:submitter');
  #nonce = 0;
  #inFlight = 0;
  #stopped = false;

  constructor(
    protected readonly l1: PublicClient<Transport, Chain>,
    protected readonly account: TransactionAccount,
    protected readonly pollIntervalMs = 1000,
  ) {}

  get address(): Address {
    return this.account.address;
  }

  // Ends the waits for the txs in flight. Their receipts reject.
  stop(): void {
    this.#stopped = true;
  }

  // `onSigned` runs before the broadcast, so the caller can record the tx before it can land.
  async send(tx: L1Tx, onSigned?: (hash: Hex) => void): Promise<SentL1Tx> {
    if (this.#stopped) {
      throw new Error('The submitter is stopped');
    }
    // With no tx in flight, every earlier tx is in a block or dead, so the chain has the next nonce. The `pending`
    // count would not do: the read RPC does not see a private tx.
    if (this.#inFlight === 0) {
      this.#nonce = await this.l1.getTransactionCount({ address: this.address, blockTag: 'latest' });
    }
    const nonce = this.#nonce;
    const raw = await this.account.signTransaction({ ...tx, nonce, chainId: this.l1.chain.id, type: 'eip1559' });
    const hash = keccak256(raw);
    onSigned?.(hash);
    try {
      await this.broadcast(raw);
    } catch (err) {
      // A JSON-RPC error is a refusal: the endpoint did not take the tx. After any other failure the endpoint can
      // have taken it, so the tx counts as sent, and its outcome decides. An internal error is such a failure:
      // Protect answers with one when its own call to the relay fails.
      const refused =
        err instanceof BaseError &&
        !(err instanceof InternalRpcError) &&
        err.walk(cause => cause instanceof RpcRequestError) !== null;
      if (refused) {
        throw err;
      }
      this.log.warn(
        `The broadcast of L1 transaction ${hash} failed, and the transaction can still land: ${String(err)}`,
      );
    }
    this.#nonce++;
    this.#inFlight++;
    this.log.debug(`Sent L1 transaction ${hash} with nonce ${nonce}`);
    return { hash, receipt: this.settle(hash, nonce, raw).finally(() => this.#inFlight--) };
  }

  protected abstract broadcast(raw: Hex): Promise<unknown>;

  protected abstract settle(hash: Hex, nonce: number, raw: Hex): Promise<TransactionReceipt | undefined>;

  // Runs `check` on every poll until it returns true. A read that fails runs again on the next poll: giving up
  // would lose the receipt of a tx that can still land.
  protected async poll(check: () => Promise<boolean>): Promise<void> {
    while (!this.#stopped) {
      try {
        if (await check()) {
          return;
        }
      } catch (err) {
        this.log.warn(`Cannot read the state of an L1 transaction: ${String(err)}`);
      }
      await sleep(this.pollIntervalMs);
    }
    throw new Error('The submitter stopped before the L1 transaction settled');
  }

  // Reads the receipt of a tx once the chain has used its nonce. Without a receipt, either the node serves it late or
  // another tx took the nonce, so the outcome is unknown.
  protected async minedReceipt(hash: Hex): Promise<TransactionReceipt> {
    let receipt: TransactionReceipt | undefined;
    let reads = 0;
    await this.poll(async () => {
      try {
        receipt = await this.l1.getTransactionReceipt({ hash });
      } catch (err) {
        if (!(err instanceof TransactionReceiptNotFoundError)) {
          throw err;
        }
      }
      return receipt !== undefined || ++reads === RECEIPT_READS;
    });
    if (!receipt) {
      throw new Error(`The node serves no receipt for L1 transaction ${hash}`);
    }
    return receipt;
  }
}

export class PublicSubmitter extends Submitter {
  protected broadcast(raw: Hex): Promise<unknown> {
    return this.l1.sendRawTransaction({ serializedTransaction: raw });
  }

  protected async settle(hash: Hex, nonce: number, raw: Hex): Promise<TransactionReceipt> {
    // Nothing declares a tx of the public mempool dead, so the wait ends only when the chain has used the nonce.
    let polls = 0;
    await this.poll(async () => {
      if ((await this.l1.getTransactionCount({ address: this.address, blockTag: 'latest' })) > nonce) {
        return true;
      }
      if (++polls % REBROADCAST_POLLS === 0) {
        await this.broadcast(raw).catch(() => {});
      }
      return false;
    });
    return await this.minedReceipt(hash);
  }
}

// Sends to Flashbots Protect, which does not include a tx that reverts, and which drops a tx after `blockRange`
// blocks.
export class FlashbotsSubmitter extends Submitter {
  readonly #endpoint: Client;

  constructor(
    l1: PublicClient<Transport, Chain>,
    account: TransactionAccount,
    private readonly blockRange: number,
    // Fast mode sends the tx to every builder. A test replaces the endpoint.
    endpoint: Transport = http(`https://rpc.flashbots.net/fast?blockRange=${blockRange}`),
    pollIntervalMs?: number,
  ) {
    super(l1, account, pollIntervalMs);
    this.#endpoint = createClient({ transport: endpoint });
  }

  protected broadcast(raw: Hex): Promise<unknown> {
    return sendRawTransaction(this.#endpoint, { serializedTransaction: raw });
  }

  protected async settle(hash: Hex, nonce: number): Promise<TransactionReceipt | undefined> {
    let lastBlock: bigint | undefined;
    let mined = false;
    await this.poll(async () => {
      const blockNumber = await this.l1.getBlockNumber({ cacheTime: 0 });
      // Protect drops the tx after block `sent + 1 + blockRange`. One more block covers an endpoint that is a block
      // ahead of the read RPC.
      lastBlock ??= blockNumber + BigInt(this.blockRange + 2);
      // The nonce decides, not the receipt: a node can serve a receipt late. The nonce is read at that block, so a
      // node that lags cannot hide a tx that landed in the window.
      mined = (await this.l1.getTransactionCount({ address: this.address, blockNumber })) > nonce;
      return mined || blockNumber > lastBlock;
    });
    return mined ? await this.minedReceipt(hash) : undefined;
  }
}
