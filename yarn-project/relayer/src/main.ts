import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { RemoteSigner } from '@aztec-labs/node-keystore';
import { createProverNodeAdminClient } from '@aztec-labs/stdlib/interfaces/server';

import {
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  createPublicClient,
  defineChain,
  getAddress,
  serializeTransaction,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import { redactedHttp } from './redacted_http.js';
import { Relayer } from './relayer.js';
import { OfacList } from './screening/ofac_list.js';
import { PredicateClient } from './screening/predicate_client.js';
import { Screener } from './screening/screener.js';
import { FlashbotsSubmitter, PublicSubmitter, type TransactionAccount } from './submitter.js';

const DEFAULT_FLASHBOTS_BLOCK_RANGE = 5;
const PREDICATE_SETTINGS = ['PREDICATE_API_KEY', 'PREDICATE_VERIFICATION_HASH', 'PREDICATE_CHAIN'];
const OXIDE_SETTINGS = ['OXIDE_ENCLAVE_URL', 'OXIDE_WITHDRAWER'];

const log = createLogger('aztec-relay:main');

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

async function createScreener(l1: PublicClient<Transport, Chain>, sender: Address): Promise<Screener | undefined> {
  const ofacScreening = process.env.OFAC_SCREENING ?? 'true';
  if (ofacScreening !== 'true' && ofacScreening !== 'false') {
    throw new Error('OFAC_SCREENING must be true or false');
  }
  const predicate = PREDICATE_SETTINGS.some(name => process.env[name])
    ? new PredicateClient({
        apiKey: env('PREDICATE_API_KEY'),
        verificationHash: env('PREDICATE_VERIFICATION_HASH'),
        chain: env('PREDICATE_CHAIN'),
      })
    : undefined;
  const ofac = ofacScreening === 'true' ? await OfacList.start(process.env.OFAC_LIST_URL || undefined) : undefined;
  if (!ofac && !predicate) {
    log.warn('Sanctions screening is off');
    return undefined;
  }
  log.info(`Sanctions screening is on: OFAC list ${ofac ? 'on' : 'off'}, Predicate ${predicate ? 'on' : 'off'}`);
  return await Screener.create(l1, sender, { ofac, predicate });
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

  // With a prover node, the relayer starts a proof when the latency tips pay for it.
  const proverNodeUrl = process.env.PROVER_NODE_ADMIN_URL;
  const prover = proverNodeUrl
    ? {
        node: createProverNodeAdminClient(proverNodeUrl, {}, undefined, process.env.PROVER_NODE_API_KEY),
        provingCostPerCheckpoint: BigInt(env('PROVING_COST_PER_CHECKPOINT')),
        provingSeconds: BigInt(env('PROVING_SECONDS')),
      }
    : undefined;

  const minRelayProfit = BigInt(process.env.MIN_RELAY_PROFIT || 0);
  if (minRelayProfit < 0n) {
    throw new Error(`MIN_RELAY_PROFIT must not be negative`);
  }

  const node = createAztecNodeClient(env('AZTEC_NODE_URL'));
  const oxide = OXIDE_SETTINGS.some(name => process.env[name])
    ? (await import('@aztec-relay/oxide')).createOxide({
        enclaveUrl: env('OXIDE_ENCLAVE_URL'),
        withdrawer: getAddress(env('OXIDE_WITHDRAWER')),
        node,
        l1,
      })
    : undefined;
  log.info(`Oxide withdrawals are ${oxide ? 'on' : 'off'}`);

  const relayer = new Relayer({
    node,
    l1,
    submitter,
    ledger: AztecAddress.fromStringUnsafe(env('RELAY_LEDGER')),
    vault: env('RELAY_VAULT') as Address,
    statePath: env('RELAYER_STATE_PATH'),
    prover,
    screener: await createScreener(l1, submitter.address),
    oxide,
    minRelayProfit,
  });
  relayer.start();
  process.once('SIGINT', () => void relayer.stop());
  process.once('SIGTERM', () => void relayer.stop());
}

void main();
