import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  http,
  maxUint256,
  parseEventLogs,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { FeeAssetHandlerAbi, RollupAbi } from '@aztec-foundation/l1-artifacts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fq, Fr } from '@aztec-labs/aztec.js/fields';
import { isL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { MockSweeperAbi, MockSweeperBytecode, RelayVaultAbi } from '@aztec-relay/l1-contracts';
import { RelayLedgerContract } from '@aztec-relay/noir-contracts.js/RelayLedger';
import { computeRequestId, splitCalldata, toRelayRequest, toRequestRelayCall } from '@aztec-relay/relay-lib';

function env(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

const l1RpcUrl = env('L1_RPC_URL');
const l2RpcUrl = env('L2_RPC_URL');
const deployerKey = env('DEPLOYER_PRIVATE_KEY');
const stateDir = process.env.STATE_DIR ?? '.deploy-state';
const deployStatePath = join(stateDir, 'deploy-state.json');
const smokeStatePath = join(stateDir, 'smoke-state.json');
const sweepGasLimit = BigInt(process.env.SWEEP_GAS_LIMIT ?? '250000');
const relayTip = BigInt(process.env.RELAY_TIP ?? (100n * 10n ** 18n).toString());
const depositAmount = BigInt(process.env.DEPOSIT_AMOUNT ?? (400n * 10n ** 18n).toString());

mkdirSync(stateDir, { recursive: true, mode: 0o700 });

const deployState = existsSync(deployStatePath) ? JSON.parse(readFileSync(deployStatePath, 'utf8')) : {};
const vault = process.env.RELAY_VAULT ?? deployState.vault;
const ledgerHex = process.env.RELAY_LEDGER ?? deployState.ledgerAddress;
if (!vault || !ledgerHex) {
  throw new Error('Set RELAY_VAULT and RELAY_LEDGER (or run deploy-contracts.mjs first)');
}
if (!deployState.l2Account) {
  throw new Error(`Missing l2Account in ${deployStatePath}; run deploy-contracts.mjs first`);
}

function loadSmoke() {
  return existsSync(smokeStatePath) ? JSON.parse(readFileSync(smokeStatePath, 'utf8')) : {};
}

function saveSmoke(s) {
  writeFileSync(smokeStatePath, JSON.stringify(s, null, 2), { mode: 0o600 });
}

const chainId = await createPublicClient({ transport: http(l1RpcUrl) }).getChainId();
const chain = defineChain({
  id: chainId,
  name: 'l1',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [l1RpcUrl] } },
});

const l1Account = privateKeyToAccount(deployerKey);
const l1 = createExtendedL1Client([l1RpcUrl], l1Account, chain);
const aztecNode = createAztecNodeClient(l2RpcUrl);
const nodeInfo = await aztecNode.getNodeInfo();

const ledgerAddress = AztecAddress.fromStringUnsafe(ledgerHex);
const rollup = nodeInfo.l1ContractAddresses.rollupAddress.toString();
const feeJuice = nodeInfo.l1ContractAddresses.feeJuiceAddress.toString();
const feeHandler = nodeInfo.l1ContractAddresses.feeAssetHandlerAddress?.toString();

const smoke = loadSmoke();

async function mined(hash) {
  const receipt = await l1.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`L1 tx failed: ${hash}`);
  }
  return receipt;
}

const wallet = await EmbeddedWallet.create(l2RpcUrl, {
  pxe: { proverEnabled: true, dataDirectory: join(stateDir, 'pxe-data') },
});

try {
  const accountManager = await wallet.createSchnorrAccount(
    Fr.fromHexString(deployState.l2Account.secret),
    Fr.fromHexString(deployState.l2Account.salt),
    Fq.fromHexString(deployState.l2Account.signingKey),
  );
  const app = accountManager.address;
  console.log('L2 App:', app.toString());

  if (!smoke.sweeper) {
    console.log('Deploying MockSweeper...');
    const res = await deployL1Contract(l1, MockSweeperAbi, MockSweeperBytecode, []);
    smoke.sweeper = res.address.toString();
    saveSmoke(smoke);
    console.log('MockSweeper:', smoke.sweeper);
  }

  if (!smoke.deposit) {
    const bal = await l1.readContract({
      address: feeJuice,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [l1Account.address],
    });
    if (bal < depositAmount) {
      if (!feeHandler) {
        throw new Error('Insufficient FeeJuice balance and no FeeAssetHandler available');
      }
      console.log('Minting FEE from FeeAssetHandler...');
      await mined(
        await l1.writeContract({
          address: feeHandler,
          abi: FeeAssetHandlerAbi,
          functionName: 'mint',
          args: [l1Account.address],
        }),
      );
    }
    console.log('Approving RelayVault for FEE...');
    await mined(
      await l1.writeContract({
        address: feeJuice,
        abi: erc20Abi,
        functionName: 'approve',
        args: [vault, maxUint256],
      }),
    );
    console.log('Calling RelayVault.deposit...');
    const receipt = await mined(
      await l1.writeContract({
        address: vault,
        abi: RelayVaultAbi,
        functionName: 'deposit',
        args: [app.toString(), depositAmount],
      }),
    );
    const [{ args }] = parseEventLogs({ abi: RelayVaultAbi, eventName: 'Credited', logs: receipt.logs });
    smoke.deposit = {
      txHash: receipt.transactionHash,
      amount: args.amount.toString(),
      messageHash: args.messageHash,
      messageIndex: args.messageIndex.toString(),
    };
    saveSmoke(smoke);
    console.log('Deposited:', smoke.deposit);
  }

  const ledger = RelayLedgerContract.at(ledgerAddress, wallet);

  if (!smoke.credited) {
    console.log('Waiting for L1-to-L2 credit message...');
    const msgHash = Fr.fromHexString(smoke.deposit.messageHash);
    while (
      (await aztecNode.getL1ToL2MessageIndex(msgHash)) === undefined ||
      !(await isL1ToL2MessageReady(aztecNode, msgHash))
    ) {
      const b = await aztecNode.getBlockNumber();
      console.log(`  Not ready yet (L2 block ${b}), waiting 15s...`);
      await new Promise(r => setTimeout(r, 15_000));
    }
    console.log('Calling RelayLedger.credit on L2...');
    const res = await ledger.methods
      .credit(app, BigInt(smoke.deposit.amount), BigInt(smoke.deposit.messageIndex))
      .send({ from: app, wait: { timeout: 300 } });
    smoke.credited = res.receipt?.txHash?.toString() ?? 'done';
    saveSmoke(smoke);
    console.log('Credited on L2! txHash:', smoke.credited);
  }

  const { result: l2Bal } = await ledger.methods.balance_of(app).simulate({ from: app });
  console.log('RelayLedger.balance_of(app):', l2Bal.toString());

  if (!smoke.request) {
    const [block, fees, ethPerFeeAsset] = await Promise.all([
      l1.getBlock(),
      l1.estimateFeesPerGas(),
      l1.readContract({ address: rollup, abi: RollupAbi, functionName: 'getEthPerFeeAsset' }),
    ]);
    const toAztec = wei => (wei * 10n ** 12n) / ethPerFeeAsset + 1n;
    const sweepId = toHex(randomBytes(32));
    const params = {
      target: smoke.sweeper,
      ...splitCalldata(encodeFunctionData({ abi: MockSweeperAbi, functionName: 'sweep', args: [sweepId] })),
      gasLimit: sweepGasLimit,
      maxAztecPerGas: 10n * toAztec(fees.maxFeePerGas) + 10n ** 12n,
      maxPriorityAztecPerGas: 10n * toAztec(fees.maxPriorityFeePerGas),
      relayTip,
      deadline: block.timestamp + 600n,
      latencyTip: 0n,
      latencyDeadline: 0n,
      salt: Fr.random().toString(),
    };
    const { method, args } = toRequestRelayCall(params);
    const request = toRelayRequest(app, params);
    const requestId = computeRequestId(request);
    console.log(`Sending RelayLedger.${method} on L2 (requestId: ${requestId}, sweepId: ${sweepId})...`);
    const res = await ledger.methods[method](...args).send({ from: app, wait: { timeout: 300 } });
    smoke.request = {
      txHash: res.receipt?.txHash?.toString() ?? res.txHash?.toString(),
      requestId,
      sweepId,
      deadline: params.deadline.toString(),
    };
    saveSmoke(smoke);
    console.log('Relay requested on L2:', smoke.request);
  }

  console.log(`Waiting for relayer to execute MockSweeper.sweep(${smoke.request.sweepId}) on L1...`);
  const start = Date.now();
  while (Date.now() - start < 300_000) {
    const swept = await l1.readContract({
      address: smoke.sweeper,
      abi: MockSweeperAbi,
      functionName: 'swept',
      args: [smoke.request.sweepId],
    });
    if (swept) {
      console.log(`SUCCESS: MockSweeper.swept(${smoke.request.sweepId}) === true`);
      break;
    }
    console.log('  Not swept yet, waiting 10s...');
    await new Promise(r => setTimeout(r, 10_000));
  }
} finally {
  await wallet.stop();
}
