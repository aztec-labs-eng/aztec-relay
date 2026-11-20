import { FeeAssetHandlerAbi } from '@aztec-foundation/l1-artifacts';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { waitForProven } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { isL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import type { TxReceipt } from '@aztec-labs/aztec.js/tx';
import { AUTOMINE_E2E_OPTS, L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import { type EndToEndContext, getPrivateKeyFromIndex, setup } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { ExecutionPayload, type TxHash } from '@aztec-labs/stdlib/tx';

import {
  MockSweeperAbi,
  MockSweeperBytecode,
  RelayExecutorAbi,
  RelayExecutorBytecode,
  RelayVaultAbi,
  RelayVaultBytecode,
} from '@aztec-relay/l1-contracts';
import { RelayLedgerContract } from '@aztec-relay/noir-contracts.js/RelayLedger';
import {
  type MessageDomain,
  type OutboxWitness,
  type RelayRequest,
  type RelayRequestParams,
  computeRequestId,
  requestMessageLeaf,
  toOutboxWitness,
  toRelayRequest,
  toRequestRelayArgs,
} from '@aztec-relay/relay-lib';
import { Relayer, type RelayerL1Client } from '@aztec-relay/relayer';

import { type Address, type Hex, type TransactionReceipt, erc20Abi, maxUint256, parseAbi, parseEventLogs } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

// Anvil accounts 0 and 2 belong to the sequencer and the prover.
const RELAYER_ACCOUNT_INDEX = 3;
const L1_POLLING_INTERVAL_MS = 250;

export const CLAIM_WINDOW = 3600n;

// The AZTEC that the app's L1 account holds for its deposits.
const FUNDING = 10_000n * 10n ** 18n;

const ROLLUP_ABI = parseAbi(['function getEthPerFeeAsset() view returns (uint256)']);

export interface SentRequest {
  params: RelayRequestParams;
  request: RelayRequest;
  id: Hex;
  receipt: TxReceipt;
}

// The suite's anvil, Aztec node and relay deployment. The first account is the app, and it requests its own relays.
export class RelaySetup {
  private constructor(
    readonly context: EndToEndContext,
    readonly l1: ExtendedViemWalletClient,
    readonly relayerL1: ExtendedViemWalletClient,
    readonly app: AztecAddress,
    readonly ledger: RelayLedgerContract,
    readonly vault: Address,
    readonly executor: Address,
    readonly sweeper: Address,
    readonly aztec: Address,
    readonly domain: MessageDomain,
  ) {}

  static async create(): Promise<RelaySetup> {
    const context = await setup(1, { ...AUTOMINE_E2E_OPTS, anvilPort: 0 });
    const { l1Client: setupClient, l1ContractAddresses } = context.deployL1ContractsValues;
    const client = (index: number) =>
      createExtendedL1Client(
        context.config.l1RpcUrls,
        privateKeyToAccount(`0x${getPrivateKeyFromIndex(index)!.toString('hex')}`),
        setupClient.chain,
        L1_POLLING_INTERVAL_MS,
      );
    const l1 = client(L1_DIRECT_WRITE_ACCOUNT_INDEX);
    const relayerL1 = client(RELAYER_ACCOUNT_INDEX);
    const app = context.accounts[0];

    const deploy = async (abi: readonly unknown[], bytecode: Hex, args: readonly unknown[] = []) =>
      (await deployL1Contract(l1, abi, bytecode, args)).address.toString();
    const executor = await deploy(RelayExecutorAbi, RelayExecutorBytecode, [
      l1ContractAddresses.rollupAddress.toString(),
    ]);
    const vault = await deploy(RelayVaultAbi, RelayVaultBytecode, [executor, CLAIM_WINDOW]);
    const sweeper = await deploy(MockSweeperAbi, MockSweeperBytecode);

    // The ledger's address commits to the vault, and the vault learns the ledger's address afterwards.
    const { contract: ledger } = await RelayLedgerContract.deploy(context.wallet, {
      immutablesHash: EthAddress.fromString(vault).toField(),
    }).send({ from: app });
    const write = async (hash: Hex) => {
      const receipt = await l1.waitForTransactionReceipt({ hash });
      expect(receipt.status).toBe('success');
    };
    await write(
      await l1.writeContract({
        address: vault,
        abi: RelayVaultAbi,
        functionName: 'initialize',
        args: [ledger.address.toString()],
      }),
    );

    const aztec = l1ContractAddresses.feeJuiceAddress.toString();
    const handler = l1ContractAddresses.feeAssetHandlerAddress!.toString();
    const mintAmount = await l1.readContract({ address: handler, abi: FeeAssetHandlerAbi, functionName: 'mintAmount' });
    for (let minted = 0n; minted < FUNDING; minted += mintAmount) {
      await write(
        await l1.writeContract({
          address: handler,
          abi: FeeAssetHandlerAbi,
          functionName: 'mint',
          args: [l1.account.address],
        }),
      );
    }
    await write(
      await l1.writeContract({ address: aztec, abi: erc20Abi, functionName: 'approve', args: [vault, maxUint256] }),
    );

    const rollupVersion = await l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'VERSION' });
    const domain = { ledger: ledger.address, vault, rollupVersion, chainId: BigInt(l1.chain.id) };
    return new RelaySetup(context, l1, relayerL1, app, ledger, vault, executor, sweeper, aztec, domain);
  }

  async teardown(): Promise<void> {
    await this.context.teardown();
  }

  get relayerAddress(): Address {
    return this.relayerL1.account.address;
  }

  startRelayer(): Relayer {
    const relayer = new Relayer({
      node: this.context.aztecNode,
      l1: this.relayerL1 as unknown as RelayerL1Client,
      ledger: this.ledger.address,
      vault: this.vault,
      pollIntervalMs: 500,
    });
    relayer.start();
    return relayer;
  }

  async sendL1(hash: Hex): Promise<TransactionReceipt> {
    const receipt = await this.l1.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe('success');
    return receipt;
  }

  async l1Time(): Promise<bigint> {
    return (await this.l1.getBlock()).timestamp;
  }

  async warpL1To(timestamp: bigint): Promise<void> {
    await this.context.aztecNodeService.getAutomineSequencer()!.warpTo(Number(timestamp));
  }

  // The price of one gas unit in AZTEC, at the current base fee and rollup price.
  async aztecPerGas(): Promise<bigint> {
    const [block, ethPerFeeAsset] = await Promise.all([this.l1.getBlock(), this.ethPerFeeAsset()]);
    return (block.baseFeePerGas! * 10n ** 12n) / ethPerFeeAsset + 1n;
  }

  ethPerFeeAsset(blockNumber?: bigint): Promise<bigint> {
    return this.l1.readContract({
      address: this.context.deployL1ContractsValues.l1ContractAddresses.rollupAddress.toString(),
      abi: ROLLUP_ABI,
      functionName: 'getEthPerFeeAsset',
      blockNumber,
    });
  }

  aztecBalance(owner: Address): Promise<bigint> {
    return this.l1.readContract({ address: this.aztec, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
  }

  remainder(): Promise<bigint> {
    return this.l1.readContract({
      address: this.vault,
      abi: RelayVaultAbi,
      functionName: 'remainders',
      args: [this.app.toString()],
    });
  }

  async ledgerBalance(): Promise<bigint> {
    const { result } = await this.ledger.methods.balance_of(this.app).simulate({ from: this.app });
    return result as bigint;
  }

  async deposit(amount: bigint): Promise<void> {
    const receipt = await this.sendL1(
      await this.l1.writeContract({
        address: this.vault,
        abi: RelayVaultAbi,
        functionName: 'deposit',
        args: [this.app.toString(), amount],
      }),
    );
    await this.credit(receipt);
  }

  // Consumes on L2 the credit message that the vault sent in `receipt`.
  async credit(receipt: TransactionReceipt): Promise<void> {
    const [{ args }] = parseEventLogs({ abi: RelayVaultAbi, eventName: 'Credited', logs: receipt.logs });
    await this.#makeMessageConsumable(Fr.fromHexString(args.messageHash));
    await this.ledger.methods
      .credit(AztecAddress.fromStringUnsafe(args.app), args.amount, args.messageIndex)
      .send({ from: this.app });
  }

  async requestRelay(params: RelayRequestParams): Promise<SentRequest> {
    const { receipt } = await this.ledger.methods
      .request_relay_512(...toRequestRelayArgs(params))
      .send({ from: this.app });
    const request = toRelayRequest(this.app, params);
    return { params, request, id: computeRequestId(request), receipt };
  }

  async prove(receipt: TxReceipt): Promise<void> {
    await this.context.aztecNodeService.getAutomineSequencer()!.prove();
    await waitForProven(this.context.aztecNode, receipt, { provenTimeout: 60 });
  }

  async outboxWitness(txHash: TxHash, requestId: Hex): Promise<OutboxWitness> {
    const witness = await this.context.aztecNode.getL2ToL1MembershipWitness(
      txHash,
      requestMessageLeaf(requestId, this.domain),
    );
    return toOutboxWitness(witness!);
  }

  async advanceL2Block(): Promise<void> {
    await this.context.wallet.sendTx(ExecutionPayload.empty(), { from: this.app });
  }

  async #makeMessageConsumable(messageHash: Fr): Promise<void> {
    const { aztecNode } = this.context;
    await retryUntil(
      async () => (await aztecNode.getL1ToL2MessageIndex(messageHash)) !== undefined,
      'inbox message sync',
      60,
      1,
    );
    await retryUntil(
      async () => {
        if (await isL1ToL2MessageReady(aztecNode, messageHash)) {
          return true;
        }
        await this.advanceL2Block();
        return false;
      },
      'inbox message in the L1-to-L2 message tree',
      120,
      1,
    );
  }
}
