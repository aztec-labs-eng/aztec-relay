import { FeeAssetHandlerAbi } from '@aztec-foundation/l1-artifacts';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { waitForProven } from '@aztec-labs/aztec.js/contracts';
import { getPublicEvents } from '@aztec-labs/aztec.js/events';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { isL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import type { TxReceipt } from '@aztec-labs/aztec.js/tx';
import { AUTOMINE_E2E_OPTS, L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import { type EndToEndContext, getPrivateKeyFromIndex, setup } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { ExecutionPayload } from '@aztec-labs/stdlib/tx';

import {
  MockSweeperAbi,
  MockSweeperBytecode,
  RelayExecutorV2Abi,
  RelayExecutorV2Bytecode,
  RelayVaultV2Abi,
  RelayVaultV2Bytecode,
} from '@aztec-relay/l1-contracts';
import { RelayLedgerV2Contract } from '@aztec-relay/noir-contracts.js/RelayLedgerV2';
import {
  type MessageDomain,
  type RelayRequest,
  type RelayRequestParams,
  computeRequestId,
  toRelayRequest,
  toRequestRelayCall,
} from '@aztec-relay/relay-lib';
import { PublicSubmitter, RelayerV2 } from '@aztec-relay/relayer';

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  createPublicClient,
  erc20Abi,
  getContractAddress,
  http,
  isAddressEqual,
  maxUint256,
  numberToHex,
  parseEventLogs,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';

const RELAYER_ACCOUNT_INDEX = 3;
const L1_POLLING_INTERVAL_MS = 250;
const FUNDING = 12_000n * 10n ** 18n;

export const SETTLE_WINDOW = 3600n;
export const SETTLE_FEE_BPS = 200n;
export const RELAY_TIP = 100n * 10n ** 18n;

export interface SentV2Request {
  params: RelayRequestParams;
  request: RelayRequest;
  id: Hex;
  seq: bigint;
  receipt: TxReceipt;
}

async function mined(l1: ExtendedViemWalletClient, hash: Hex): Promise<TransactionReceipt> {
  const receipt = await l1.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe('success');
  return receipt;
}

export class RelayV2Setup {
  private constructor(
    readonly context: EndToEndContext,
    readonly l1: ExtendedViemWalletClient,
    readonly relayerL1: PublicClient<Transport, Chain>,
    readonly relayerAccount: PrivateKeyAccount,
    readonly app: AztecAddress,
    readonly ledger: RelayLedgerV2Contract,
    readonly vault: Address,
    readonly executor: Address,
    readonly sweeper: Address,
    readonly aztec: Address,
    readonly domain: MessageDomain,
    private readonly stateDir: string,
  ) {}

  static async create(): Promise<RelayV2Setup> {
    const context = await setup(1, { ...AUTOMINE_E2E_OPTS, anvilPort: 0, priorityFeeBumpPercentage: 0 });
    const { l1Client: setupClient, l1ContractAddresses } = context.deployL1ContractsValues;
    const account = (index: number) => privateKeyToAccount(`0x${getPrivateKeyFromIndex(index)!.toString('hex')}`);
    const l1 = createExtendedL1Client(
      context.config.l1RpcUrls,
      account(L1_DIRECT_WRITE_ACCOUNT_INDEX),
      setupClient.chain,
      L1_POLLING_INTERVAL_MS,
    );
    const relayerL1 = createPublicClient({ chain: setupClient.chain, transport: http(context.config.l1RpcUrls[0]) });
    const app = context.accounts[0];

    const deploy = async (abi: readonly unknown[], bytecode: Hex, args: readonly unknown[] = []) =>
      (await deployL1Contract(l1, abi, bytecode, args)).address.toString();
    const rollup = l1ContractAddresses.rollupAddress.toString();
    const executor = await deploy(RelayExecutorV2Abi, RelayExecutorV2Bytecode, [rollup, SETTLE_WINDOW]);
    const sweeper = await deploy(MockSweeperAbi, MockSweeperBytecode);

    const vault = getContractAddress({
      from: l1.account.address,
      nonce: BigInt(await l1.getTransactionCount({ address: l1.account.address })),
    });
    const ledgerDeployment = RelayLedgerV2Contract.deploy(context.wallet, {
      immutablesHash: EthAddress.fromString(vault).toField(),
      deployer: app,
    });
    const ledgerAddress = await ledgerDeployment.getAddress();
    const deployed = await deploy(RelayVaultV2Abi, RelayVaultV2Bytecode, [
      executor,
      ledgerAddress.toString(),
      SETTLE_WINDOW,
      SETTLE_FEE_BPS,
    ]);
    expect(isAddressEqual(deployed, vault)).toBe(true);
    const { contract: ledger } = await ledgerDeployment.send({ from: app });
    expect(ledger.address).toEqual(ledgerAddress);
    const write = (hash: Hex) => mined(l1, hash);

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

    const rollupVersion = await l1.readContract({ address: vault, abi: RelayVaultV2Abi, functionName: 'VERSION' });
    const domain = { ledger: ledger.address, vault, rollupVersion, chainId: BigInt(l1.chain.id) };
    return new RelayV2Setup(
      context,
      l1,
      relayerL1,
      account(RELAYER_ACCOUNT_INDEX),
      app,
      ledger,
      vault,
      executor,
      sweeper,
      aztec,
      domain,
      mkdtempSync(join(tmpdir(), 'aztec-relay-v2-')),
    );
  }

  async teardown(): Promise<void> {
    await this.context.teardown();
    rmSync(this.stateDir, { recursive: true, force: true });
  }

  get relayerAddress(): Address {
    return this.relayerAccount.address;
  }

  startRelayer(withdrawTo?: Address): RelayerV2 {
    const relayer = new RelayerV2({
      node: this.context.aztecNode,
      l1: this.relayerL1,
      submitter: new PublicSubmitter(this.relayerL1, this.relayerAccount),
      ledger: this.ledger.address,
      vault: this.vault,
      statePath: join(this.stateDir, `${randomUUID()}.json`),
      withdrawTo,
      pollIntervalMs: 500,
    });
    relayer.start();
    return relayer;
  }

  sendL1(hash: Hex): Promise<TransactionReceipt> {
    return mined(this.l1, hash);
  }

  async l1Time(): Promise<bigint> {
    return (await this.l1.getBlock()).timestamp;
  }

  async warpL1To(timestamp: bigint): Promise<void> {
    await this.context.aztecNodeService.getAutomineSequencer()!.warpTo(Number(timestamp));
  }

  async aztecPerGas(): Promise<bigint> {
    const [block, ethPerFeeAsset] = await Promise.all([
      this.l1.getBlock(),
      this.l1.readContract({
        address: this.context.deployL1ContractsValues.l1ContractAddresses.rollupAddress.toString(),
        abi: [
          {
            type: 'function',
            name: 'getEthPerFeeAsset',
            inputs: [],
            outputs: [{ type: 'uint256' }],
            stateMutability: 'view',
          },
        ],
        functionName: 'getEthPerFeeAsset',
      }),
    ]);
    return (block.baseFeePerGas! * 10n ** 12n) / ethPerFeeAsset + 1n;
  }

  aztecBalance(owner: Address): Promise<bigint> {
    return this.l1.readContract({ address: this.aztec, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
  }

  vaultRead<F extends 'balances' | 'remainders' | 'isSpent' | 'isRefunded'>(
    functionName: F,
    arg: F extends 'balances' ? Address : F extends 'remainders' ? Hex : bigint,
  ) {
    return this.l1.readContract({
      address: this.vault,
      abi: RelayVaultV2Abi,
      functionName: functionName as never,
      args: [arg as never],
    }) as Promise<F extends 'balances' | 'remainders' ? bigint : boolean>;
  }

  async deposit(amount: bigint): Promise<void> {
    const receipt = await this.sendL1(
      await this.l1.writeContract({
        address: this.vault,
        abi: RelayVaultV2Abi,
        functionName: 'deposit',
        args: [this.app.toString(), amount],
      }),
    );
    const [{ args }] = parseEventLogs({ abi: RelayVaultV2Abi, eventName: 'Credited', logs: receipt.logs });
    const { aztecNode } = this.context;
    const messageHash = Fr.fromHexString(args.messageHash);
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
    await this.ledger.methods
      .credit(AztecAddress.fromStringUnsafe(args.app), args.amount, args.messageIndex)
      .send({ from: this.app });
  }

  async requestRelay(params: RelayRequestParams): Promise<SentV2Request> {
    const { method, args } = toRequestRelayCall(params);
    const { receipt } = await this.ledger.methods[method](...args).send({ from: this.app });
    const request = toRelayRequest(this.app, params);
    const id = computeRequestId(request);
    const { events } = await getPublicEvents<{ request_id: bigint; seq: bigint }>(
      this.context.aztecNode,
      RelayLedgerV2Contract.events.RelayRequested,
      {
        contractAddress: this.ledger.address,
        fromBlock: BlockNumber(receipt.blockNumber!),
        toBlock: BlockNumber(receipt.blockNumber! + 1),
      },
    );
    const event = events.find(e => numberToHex(e.event.request_id, { size: 32 }) === id);
    expect(event).toBeDefined();
    return { params, request, id, seq: event!.event.seq, receipt };
  }

  async prove(receipt: TxReceipt): Promise<void> {
    await this.context.aztecNodeService.getAutomineSequencer()!.prove();
    await waitForProven(this.context.aztecNode, receipt, { provenTimeout: 60 });
  }

  async advanceL2Block(): Promise<void> {
    await this.context.wallet.sendTx(ExecutionPayload.empty(), { from: this.app });
  }

  async executorBatches(): Promise<number> {
    const logs = await this.l1.getContractEvents({
      address: this.executor,
      abi: RelayExecutorV2Abi,
      eventName: 'BatchExecuted',
      fromBlock: 0n,
    });
    return logs.length;
  }
}
