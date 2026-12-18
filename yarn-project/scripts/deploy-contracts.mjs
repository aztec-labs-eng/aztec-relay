import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, defineChain, getContractAddress, http, isAddressEqual } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { L1FeeJuicePortalManager } from '@aztec-labs/aztec.js/ethereum';
import { FeeJuicePaymentMethodWithClaim } from '@aztec-labs/aztec.js/fee';
import { Fq, Fr } from '@aztec-labs/aztec.js/fields';
import { isL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import { createLogger } from '@aztec-labs/foundation/log';
import { getContractInstanceFromInstantiationParams } from '@aztec-labs/stdlib/contract';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import {
  OxideWithdrawerAbi,
  OxideWithdrawerBytecode,
  ProofTimestamperAbi,
  ProofTimestamperBytecode,
  RelayExecutorAbi,
  RelayExecutorBytecode,
  RelayVaultAbi,
  RelayVaultBytecode,
} from '@aztec-relay/l1-contracts';
import { RelayLedgerContract } from '@aztec-relay/noir-contracts.js/RelayLedger';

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
const phase = process.env.DEPLOY_PHASE ?? process.argv[2] ?? 'all';
const mintFeeJuice = (process.env.MINT_FEE_JUICE ?? 'true') !== 'false';
const stateDir = process.env.STATE_DIR ?? '.deploy-state';
const statePath = join(stateDir, 'deploy-state.json');

mkdirSync(stateDir, { recursive: true, mode: 0o700 });

function loadState() {
  return existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
}

function saveState(state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
}

const log = createLogger('deploy-contracts');
const chainId = await createPublicClient({ transport: http(l1RpcUrl) }).getChainId();
const chain = defineChain({
  id: chainId,
  name: 'l1',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [l1RpcUrl] } },
});

const account = privateKeyToAccount(deployerKey);
const l1 = createExtendedL1Client([l1RpcUrl], account, chain);
const aztecNode = createAztecNodeClient(l2RpcUrl);

const state = loadState();
const nodeInfo = await aztecNode.getNodeInfo();
const rollup = nodeInfo.l1ContractAddresses.rollupAddress.toString();
console.log('Deployer:', account.address);
console.log('Chain ID:', chainId, 'Node version:', nodeInfo.nodeVersion, 'Rollup:', rollup);

async function deployL1(abi, bytecode, args) {
  const res = await deployL1Contract(l1, abi, bytecode, args);
  return res.address.toString();
}

if (phase === 'l1' || phase === 'all') {
  if (!state.executor) {
    console.log('Deploying RelayExecutor...');
    state.executor = await deployL1(RelayExecutorAbi, RelayExecutorBytecode, [rollup]);
    saveState(state);
    console.log('RelayExecutor:', state.executor);
  }
  if (!state.timestamper) {
    console.log('Deploying ProofTimestamper...');
    state.timestamper = await deployL1(ProofTimestamperAbi, ProofTimestamperBytecode, [rollup]);
    saveState(state);
    console.log('ProofTimestamper:', state.timestamper);
  }
  if (!state.vault) {
    const nonce = BigInt(await l1.getTransactionCount({ address: account.address }));
    const predictedVault = getContractAddress({ from: account.address, nonce });
    const ledgerInstance = await getContractInstanceFromInstantiationParams(RelayLedgerContract.artifact, {
      salt: Fr.ZERO,
      deployer: AztecAddress.ZERO,
      immutablesHash: EthAddress.fromString(predictedVault).toField(),
    });
    const ledgerAddress = ledgerInstance.address.toString();
    console.log('Predicted RelayVault:', predictedVault, '(nonce:', nonce.toString() + ')');
    console.log('Computed RelayLedger:', ledgerAddress);

    console.log('Deploying RelayVault...');
    const deployedVault = await deployL1(RelayVaultAbi, RelayVaultBytecode, [
      state.executor,
      state.timestamper,
      ledgerAddress,
    ]);
    if (!isAddressEqual(deployedVault, predictedVault)) {
      throw new Error(`Vault address mismatch: expected ${predictedVault}, got ${deployedVault}`);
    }
    state.vault = deployedVault;
    state.ledgerAddress = ledgerAddress;
    state.rollup = rollup;
    saveState(state);
    console.log('RelayVault:', state.vault);
  }
  if (!state.oxideWithdrawer) {
    console.log('Deploying OxideWithdrawer...');
    state.oxideWithdrawer = await deployL1(OxideWithdrawerAbi, OxideWithdrawerBytecode, []);
    saveState(state);
    console.log('OxideWithdrawer:', state.oxideWithdrawer);
  }
}

if (phase === 'l2' || phase === 'all') {
  if (!state.vault || !state.ledgerAddress) {
    throw new Error('Run L1 deployment first');
  }
  const pxeDir = join(stateDir, 'pxe-data');
  mkdirSync(pxeDir, { recursive: true, mode: 0o700 });
  const wallet = await EmbeddedWallet.create(l2RpcUrl, {
    pxe: { proverEnabled: true, dataDirectory: pxeDir },
  });

  try {
    if (!state.l2Account) {
      state.l2Account = {
        secret: Fr.random().toString(),
        salt: Fr.random().toString(),
        signingKey: Fq.random().toString(),
      };
      saveState(state);
    }
    const accountManager = await wallet.createSchnorrAccount(
      Fr.fromHexString(state.l2Account.secret),
      Fr.fromHexString(state.l2Account.salt),
      Fq.fromHexString(state.l2Account.signingKey),
    );
    const l2Addr = accountManager.address;
    console.log('L2 deployer account:', l2Addr.toString());

    if (!state.feeJuiceClaim) {
      console.log('Bridging FeeJuice from L1 to L2...');
      const portalManager = await L1FeeJuicePortalManager.new(aztecNode, l1, log);
      const claim = await portalManager.bridgeTokensPublic(l2Addr, undefined, mintFeeJuice);
      state.feeJuiceClaim = {
        claimAmount: claim.claimAmount.toString(),
        claimSecret: claim.claimSecret.toString(),
        claimSecretHex: claim.claimSecretHex,
        messageHash: claim.messageHash,
        messageLeafIndex: claim.messageLeafIndex.toString(),
      };
      saveState(state);
      console.log('Bridged FeeJuice:', state.feeJuiceClaim);
    }

    const claim = {
      claimAmount: BigInt(state.feeJuiceClaim.claimAmount),
      claimSecret: Fr.fromHexString(state.feeJuiceClaim.claimSecret),
      claimSecretHex: state.feeJuiceClaim.claimSecretHex,
      messageHash: state.feeJuiceClaim.messageHash,
      messageLeafIndex: BigInt(state.feeJuiceClaim.messageLeafIndex),
    };

    if (!state.l2AccountDeployed) {
      console.log('Waiting for L1-to-L2 FeeJuice message...');
      const msgHash = Fr.fromHexString(claim.messageHash);
      while (
        (await aztecNode.getL1ToL2MessageIndex(msgHash)) === undefined ||
        !(await isL1ToL2MessageReady(aztecNode, msgHash))
      ) {
        const blockNum = await aztecNode.getBlockNumber();
        console.log(`  Not ready yet (L2 block ${blockNum}), waiting 15s...`);
        await new Promise(r => setTimeout(r, 15_000));
      }
      console.log('Deploying L2 account and claiming FeeJuice...');
      const paymentMethod = new FeeJuicePaymentMethodWithClaim(l2Addr, claim);
      const deployMethod = await accountManager.getDeployMethod();
      const sent = await deployMethod.send({
        from: NO_FROM,
        fee: { paymentMethod },
        wait: { timeout: 300 },
      });
      console.log('L2 account deployed! txHash:', sent.receipt?.txHash?.toString() ?? sent.txHash?.toString());
      state.l2AccountDeployed = true;
      saveState(state);
    }

    if (!state.ledgerDeployed) {
      console.log('Deploying RelayLedger on L2...');
      const ledgerDeployment = RelayLedgerContract.deploy(wallet, {
        immutablesHash: EthAddress.fromString(state.vault).toField(),
        universalDeploy: true,
        salt: Fr.ZERO,
      });
      const computedAddr = await ledgerDeployment.getAddress();
      if (computedAddr.toString() !== state.ledgerAddress) {
        throw new Error(`Ledger address mismatch: expected ${state.ledgerAddress}, got ${computedAddr.toString()}`);
      }
      const res = await ledgerDeployment.send({
        from: l2Addr,
        wait: { timeout: 300 },
      });
      console.log('RelayLedger deployed at:', res.contract.address.toString());
      state.ledgerDeployed = true;
      saveState(state);
    }

    const onChain = await aztecNode.getContract(AztecAddress.fromStringUnsafe(state.ledgerAddress));
    if (!onChain) {
      throw new Error('RelayLedger not found on L2 node');
    }
    console.log('Deployment verified:', {
      rollup: state.rollup,
      executor: state.executor,
      timestamper: state.timestamper,
      vault: state.vault,
      oxideWithdrawer: state.oxideWithdrawer,
      ledger: state.ledgerAddress,
    });
  } finally {
    await wallet.stop();
  }
}
