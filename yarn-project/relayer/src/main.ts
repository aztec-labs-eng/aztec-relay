import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';

import { type Address, type Hex, createPublicClient, createWalletClient, defineChain, http, publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { Relayer } from './relayer.js';

function env(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

async function main() {
  const l1RpcUrl = env('L1_RPC_URL');
  const chainId = await createPublicClient({ transport: http(l1RpcUrl) }).getChainId();
  const chain = defineChain({
    id: chainId,
    name: 'l1',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [l1RpcUrl] } },
  });
  const l1 = createWalletClient({
    account: privateKeyToAccount(env('RELAYER_PRIVATE_KEY') as Hex),
    chain,
    transport: http(l1RpcUrl),
  }).extend(publicActions);

  const relayer = new Relayer({
    node: createAztecNodeClient(env('AZTEC_NODE_URL')),
    l1,
    ledger: AztecAddress.fromStringUnsafe(env('RELAY_LEDGER')),
    vault: env('RELAY_VAULT') as Address,
  });
  relayer.start();
  process.once('SIGINT', () => void relayer.stop());
  process.once('SIGTERM', () => void relayer.stop());
}

void main();
