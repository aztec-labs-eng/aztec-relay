import { FeeAssetHandlerAbi, InboxAbi, RollupAbi } from '@aztec-foundation/l1-artifacts';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { waitForProven } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { isL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import type { TxReceipt } from '@aztec-labs/aztec.js/tx';
import {
  AUTOMINE_E2E_OPTS,
  L1_DIRECT_WRITE_ACCOUNT_INDEX,
  PIPELINING_SETUP_OPTS,
} from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import {
  type EndToEndContext,
  createAndSyncProverNode,
  getPrivateKeyFromIndex,
  setup,
} from '@aztec-labs/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { ExecutionPayload, type TxHash } from '@aztec-labs/stdlib/tx';

import {
  MockSweeperAbi,
  MockSweeperBytecode,
  ProofTimestamperAbi,
  ProofTimestamperBytecode,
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
  computeCreditContent,
  computeRequestId,
  paidGas,
  requestMessageLeaf,
  toOutboxWitness,
  toRelayRequest,
  toRequestRelayCall,
} from '@aztec-relay/relay-lib';
import {
  type ProverConfig,
  PublicSubmitter,
  Relayer,
  type RelayerConfig,
  type Screener,
  type Submitter,
} from '@aztec-relay/relayer';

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
  parseEventLogs,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';

const PROVER_ACCOUNT_INDEX = 2;
const RELAYER_ACCOUNT_INDEX = 3;
export const L1_POLLING_INTERVAL_MS = 250;

export const CLAIM_WINDOW = 86_400n;
export const RELAY_TIP = 100n * 10n ** 18n;
const LATENCY_TIP_GAS = 3_000_000n;

const FUNDING = 16_000n * 10n ** 18n;

async function mined(l1: ExtendedViemWalletClient, hash: Hex): Promise<TransactionReceipt> {
  const receipt = await l1.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe('success');
  return receipt;
}

export interface SentRequest {
  params: RelayRequestParams;
  request: RelayRequest;
  id: Hex;
  receipt: TxReceipt;
}

export class RelaySetup {
  private proverNode?: Awaited<ReturnType<typeof createAndSyncProverNode>>['proverNode'];

  private constructor(
    readonly context: EndToEndContext,
    readonly l1: ExtendedViemWalletClient,
    readonly relayerL1: PublicClient<Transport, Chain>,
    readonly relayerAccount: PrivateKeyAccount,
    readonly app: AztecAddress,
    readonly ledger: RelayLedgerContract,
    readonly vault: Address,
    readonly executor: Address,
    readonly timestamper: Address,
    readonly sweeper: Address,
    readonly aztec: Address,
    readonly domain: MessageDomain,
    private readonly stateDir: string,
    private readonly l1PollingIntervalMs: number | undefined,
  ) {}

  static async create({
    prover = false,
    context: existing,
  }: { prover?: boolean; context?: EndToEndContext } = {}): Promise<RelaySetup> {
    const context =
      existing ??
      (await setup(1, {
        ...(prover
          ? { ...PIPELINING_SETUP_OPTS, aztecSlotDuration: 16, blockDurationMs: 2500, aztecProofSubmissionEpochs: 16 }
          : AUTOMINE_E2E_OPTS),
        anvilPort: 0,
        priorityFeeBumpPercentage: 0,
      }));
    const { l1Client: setupClient, l1ContractAddresses } = context.deployL1ContractsValues;
    const account = (index: number) => privateKeyToAccount(`0x${getPrivateKeyFromIndex(index)!.toString('hex')}`);
    const l1PollingIntervalMs = prover ? undefined : L1_POLLING_INTERVAL_MS;
    const l1 = createExtendedL1Client(
      context.config.l1RpcUrls,
      account(L1_DIRECT_WRITE_ACCOUNT_INDEX),
      setupClient.chain,
      l1PollingIntervalMs,
    );
    const relayerL1 = createPublicClient({ chain: setupClient.chain, transport: http(context.config.l1RpcUrls[0]) });
    const relayerAccount = account(RELAYER_ACCOUNT_INDEX);
    const app = context.accounts[0];

    const deploy = async (abi: readonly unknown[], bytecode: Hex, args: readonly unknown[] = []) =>
      (await deployL1Contract(l1, abi, bytecode, args)).address.toString();
    const rollup = l1ContractAddresses.rollupAddress.toString();
    const executor = await deploy(RelayExecutorAbi, RelayExecutorBytecode, [rollup]);
    const timestamper = await deploy(ProofTimestamperAbi, ProofTimestamperBytecode, [rollup]);
    const sweeper = await deploy(MockSweeperAbi, MockSweeperBytecode);

    const vault = getContractAddress({
      from: l1.account.address,
      nonce: BigInt(await l1.getTransactionCount({ address: l1.account.address })),
    });
    const ledgerDeployment = RelayLedgerContract.deploy(context.wallet, {
      immutablesHash: EthAddress.fromString(vault).toField(),
      deployer: app,
    });
    const ledgerAddress = await ledgerDeployment.getAddress();
    const deployed = await deploy(RelayVaultAbi, RelayVaultBytecode, [executor, timestamper, ledgerAddress.toString()]);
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

    const rollupVersion = await l1.readContract({ address: vault, abi: RelayVaultAbi, functionName: 'VERSION' });
    const domain = { ledger: ledger.address, vault, rollupVersion, chainId: BigInt(l1.chain.id) };
    const stateDir = mkdtempSync(join(tmpdir(), 'aztec-relay-'));
    return new RelaySetup(
      context,
      l1,
      relayerL1,
      relayerAccount,
      app,
      ledger,
      vault,
      executor,
      timestamper,
      sweeper,
      aztec,
      domain,
      stateDir,
      l1PollingIntervalMs,
    );
  }

  async teardown(): Promise<void> {
    await this.proverNode?.stop();
    await this.context.teardown();
    rmSync(this.stateDir, { recursive: true, force: true });
  }

  get relayerAddress(): Address {
    return this.relayerAccount.address;
  }

  newStatePath(): string {
    return join(this.stateDir, `${randomUUID()}.json`);
  }

  startRelayer({
    submitter = new PublicSubmitter(this.relayerL1, this.relayerAccount, this.l1PollingIntervalMs),
    statePath = this.newStatePath(),
    prover,
    screener,
    oxide,
    minRelayProfit,
  }: {
    submitter?: Submitter;
    statePath?: string;
    prover?: ProverConfig;
    screener?: Screener;
    oxide?: RelayerConfig['oxide'];
    minRelayProfit?: bigint;
  } = {}): Relayer {
    const relayer = new Relayer({
      node: this.context.aztecNode,
      l1: this.relayerL1,
      submitter,
      ledger: this.ledger.address,
      vault: this.vault,
      statePath,
      prover,
      screener,
      oxide,
      minRelayProfit,
      pollIntervalMs: 500,
    });
    relayer.start();
    return relayer;
  }

  sendL1(hash: Hex): Promise<TransactionReceipt> {
    return mined(this.l1, hash);
  }

  async mineL1Block(): Promise<void> {
    await this.context.ethCheatCodes.mine();
  }

  async setNextL1BaseFee(baseFee: bigint): Promise<void> {
    await this.context.ethCheatCodes.setNextBlockBaseFeePerGas(baseFee);
    await this.mineL1Block();
  }

  async l1Time(): Promise<bigint> {
    return (await this.l1.getBlock()).timestamp;
  }

  async warpL1To(timestamp: bigint): Promise<void> {
    await this.context.aztecNodeService.getAutomineSequencer()!.warpTo(Number(timestamp));
  }

  async maxAztecFeesPerGas(): Promise<Pick<RelayRequestParams, 'maxAztecPerGas' | 'maxPriorityAztecPerGas'>> {
    const [fees, ethPerFeeAsset] = await Promise.all([this.l1.estimateFeesPerGas(), this.ethPerFeeAsset()]);
    const toAztec = (wei: bigint) => (2n * wei * 10n ** 12n) / ethPerFeeAsset + 1n;
    return {
      maxAztecPerGas: toAztec(fees.maxFeePerGas),
      maxPriorityAztecPerGas: toAztec(fees.maxPriorityFeePerGas),
    };
  }

  ethPerFeeAsset(blockNumber?: bigint): Promise<bigint> {
    return this.l1.readContract({
      address: this.context.deployL1ContractsValues.l1ContractAddresses.rollupAddress.toString(),
      abi: RollupAbi,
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
    const [{ args }] = parseEventLogs({ abi: InboxAbi, eventName: 'MessageSent', logs: receipt.logs });
    expect(args.message.content).toEqual(computeCreditContent(this.app.toString(), amount));
    await this.credit(receipt);
  }

  async credit(receipt: TransactionReceipt): Promise<void> {
    const [{ args }] = parseEventLogs({ abi: RelayVaultAbi, eventName: 'Credited', logs: receipt.logs });
    await this.#makeMessageConsumable(Fr.fromHexString(args.messageHash));
    await this.ledger.methods
      .credit(AztecAddress.fromStringUnsafe(args.app), args.amount, args.messageIndex)
      .send({ from: this.app });
  }

  requestRelayCall(params: RelayRequestParams) {
    const { method, args } = toRequestRelayCall(params);
    return this.ledger.methods[method](...args);
  }

  async requestRelay(params: RelayRequestParams): Promise<SentRequest> {
    const { receipt } = await this.requestRelayCall(params).send({ from: this.app });
    const request = toRelayRequest(this.app, params);
    return { params, request, id: computeRequestId(request), receipt };
  }

  async expectPaidGasToCoverTransaction(request: RelayRequest): Promise<void> {
    const [executed] = await this.l1.getContractEvents({
      address: this.executor,
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: computeRequestId(request) },
      fromBlock: 0n,
    });
    const { gasUsed } = await this.l1.getTransactionReceipt({ hash: executed.transactionHash });
    expect(paidGas(request, executed.args.callGas!)).toBeGreaterThanOrEqual(gasUsed);
  }

  async proofLatencyTip(): Promise<bigint> {
    const { maxFeePerGas } = await this.l1.estimateFeesPerGas();
    return (LATENCY_TIP_GAS * maxFeePerGas * 10n ** 12n) / (await this.ethPerFeeAsset());
  }

  async startProverNode(): Promise<ProverConfig['node']> {
    const { cheatCodes, config, dateProvider, telemetryClient, genesis, aztecNodeService, directoryToCleanup } =
      this.context;
    await cheatCodes.rollup.advanceToNextEpoch();
    await cheatCodes.rollup.markAsProven();
    await retryUntil(
      () =>
        this.advanceL2Block().then(
          () => true,
          () => undefined,
        ),
      'tx after the epoch warp',
      180,
      5,
    );
    const overrides = {
      dataDirectory: join(directoryToCleanup, 'prover-node'),
      proverId: EthAddress.fromString(this.relayerAddress),
      proofSubmissionTargetAddress: EthAddress.fromString(this.timestamper),
      proverNodeDisableFullEpochProving: true,
    };
    ({ proverNode: this.proverNode } = await createAndSyncProverNode(
      `0x${getPrivateKeyFromIndex(PROVER_ACCOUNT_INDEX)!.toString('hex')}`,
      config,
      overrides,
      { dateProvider, p2pClientDeps: { rpcTxProviders: [aztecNodeService] }, telemetry: telemetryClient },
      { genesis },
    ));
    return this.proverNode.getProverNode()!;
  }

  async prove(receipt: TxReceipt): Promise<void> {
    await this.context.aztecNodeService.getAutomineSequencer()!.prove();
    await waitForProven(this.context.aztecNode, receipt, { provenTimeout: 60 });
  }

  async finalize(): Promise<void> {
    const { aztecNode } = this.context;
    const proven = await aztecNode.getBlockNumber('proven');
    await retryUntil(
      async () => {
        await this.mineL1Block();
        return (await aztecNode.getBlockNumber('finalized')) >= proven;
      },
      'proven blocks finalized',
      60,
      0.5,
    );
  }

  async proveAs(prover: Address): Promise<void> {
    const { aztecNode, aztecNodeService, ethCheatCodes, deployL1ContractsValues } = this.context;
    const checkpoint = (await aztecNode.getChainTips()).checkpointed.checkpoint.number;
    await ethCheatCodes.store(
      deployL1ContractsValues.l1ContractAddresses.rollupAddress,
      ethCheatCodes.keccak256(BigInt(RollupContract.stfStorageSlot) + 3n, BigInt(checkpoint)),
      BigInt(prover) | (1n << 160n),
    );
    await aztecNodeService.getAutomineSequencer()!.prove(checkpoint);
  }

  async timestampProvenTip(): Promise<void> {
    const rollup = this.context.deployL1ContractsValues.l1ContractAddresses.rollupAddress.toString();
    const checkpoint = await this.l1.readContract({
      address: rollup,
      abi: RollupAbi,
      functionName: 'getProvenCheckpointNumber',
    });
    const epoch = await this.l1.readContract({
      address: rollup,
      abi: RollupAbi,
      functionName: 'getEpochForCheckpoint',
      args: [checkpoint],
    });
    const [first] = await this.context.aztecNode.getCheckpointsData({ epoch: EpochNumber(Number(epoch)) });
    const { ethCheatCodes } = this.context;
    const slot = ethCheatCodes.keccak256(ethCheatCodes.keccak256(0n, epoch), 0n);
    const record = (await this.l1Time()) | (BigInt(first.checkpointNumber) << 64n) | (checkpoint << 128n);
    await ethCheatCodes.store(EthAddress.fromString(this.timestamper), slot, record);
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
