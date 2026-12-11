import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RemoteSigner } from '@aztec-labs/node-keystore';
import { createProverNodeAdminClient } from '@aztec-labs/stdlib/interfaces/server';

import { type Address, type Hex, createPublicClient, defineChain, serializeTransaction } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import { redactedHttp } from './redacted_http.js';
import { Relayer } from './relayer.js';
import { RelayerV2 } from './relayer_v2.js';
import { FlashbotsSubmitter, PublicSubmitter, type TransactionAccount } from './submitter.js';

const DEFAULT_FLASHBOTS_BLOCK_RANGE = 5;

function env(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

async function createAccount(): Promise<TransactionAccount> {
  const web3SignerUrl = process.env.WEB3_SIGNER_URL;
  if (!web3SignerUrl) {
    return privateKeyToAccount(env('RELAYER_PRIVATE_KEY') as Hex);
  }

  const address = env('RELAYER_ADDRESS') as Address;
  await RemoteSigner.validateAccess(web3SignerUrl, [address]);
  const signer = new RemoteSigner(EthAddress.fromString(address), web3SignerUrl);
  return {
    address,
    async signTransaction(transaction) {
      const signature = await signer.signTransaction(transaction);
      return serializeTransaction(transaction, signature.toViemTransactionSignature());
    },
  };
}

async function main() {
  const l1RpcUrl = env('L1_RPC_URL');
  // Flashbots Protect meters reads, so it gets only the submissions.
  const { hostname } = new URL(l1RpcUrl);
  if (hostname === 'flashbots.net' || hostname.endsWith('.flashbots.net')) {
    throw new Error('L1_RPC_URL is the RPC for reads, and cannot be Flashbots Protect');
  }
  const chainId = await createPublicClient({ transport: redactedHttp(l1RpcUrl) }).getChainId();
  const chain = defineChain({
    id: chainId,
    name: 'l1',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [l1RpcUrl] } },
  });
  const l1 = createPublicClient({ chain, transport: redactedHttp(l1RpcUrl) });
  const account = await createAccount();

  // Only mainnet has a Protect endpoint that includes txs. Every other chain sends through the read RPC, to the
  // public mempool.
  let submitter;
  if (chainId === mainnet.id) {
    const blockRange = Number(process.env.FLASHBOTS_BLOCK_RANGE ?? DEFAULT_FLASHBOTS_BLOCK_RANGE);
    if (!Number.isInteger(blockRange) || blockRange < 1) {
      throw new Error(`FLASHBOTS_BLOCK_RANGE must be a positive number of blocks`);
    }
    submitter = new FlashbotsSubmitter(l1, account, blockRange);
  } else {
    submitter = new PublicSubmitter(l1, account);
  }

  if (process.env.RELAY_V2 === 'true') {
    const relayerV2 = new RelayerV2({
      node: createAztecNodeClient(env('AZTEC_NODE_URL')),
      l1,
      submitter,
      ledger: AztecAddress.fromStringUnsafe(env('RELAY_LEDGER')),
      vault: env('RELAY_VAULT') as Address,
      statePath: env('RELAYER_STATE_PATH'),
      withdrawTo: process.env.RELAYER_WITHDRAW_TO as Address | undefined,
      minWithdrawal: process.env.RELAYER_MIN_WITHDRAWAL ? BigInt(process.env.RELAYER_MIN_WITHDRAWAL) : undefined,
    });
    relayerV2.start();
    process.once('SIGINT', () => void relayerV2.stop());
    process.once('SIGTERM', () => void relayerV2.stop());
    return;
  }

  // With a prover node, the relayer starts a proof when the latency tips pay for it.
  const proverNodeUrl = process.env.PROVER_NODE_ADMIN_URL;
  const prover = proverNodeUrl
    ? {
        node: createProverNodeAdminClient(proverNodeUrl, {}, undefined, process.env.PROVER_NODE_API_KEY),
        provingCostPerCheckpoint: BigInt(env('PROVING_COST_PER_CHECKPOINT')),
        provingSeconds: BigInt(env('PROVING_SECONDS')),
      }
    : undefined;

  const relayer = new Relayer({
    node: createAztecNodeClient(env('AZTEC_NODE_URL')),
    l1,
    submitter,
    ledger: AztecAddress.fromStringUnsafe(env('RELAY_LEDGER')),
    vault: env('RELAY_VAULT') as Address,
    statePath: env('RELAYER_STATE_PATH'),
    prover,
  });
  relayer.start();
  process.once('SIGINT', () => void relayer.stop());
  process.once('SIGTERM', () => void relayer.stop());
}

void main();
