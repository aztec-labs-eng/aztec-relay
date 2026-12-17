import {
  type Address,
  type Chain,
  type Log,
  type PublicClient,
  type Transport,
  slice,
  toEventSelector,
  zeroAddress,
} from 'viem';

import type { L1Tx } from '../submitter.js';
import type { OfacList } from './ofac_list.js';
import type { PredicateClient } from './predicate_client.js';

export interface ScreenerChecks {
  ofac?: OfacList;
  predicate?: PredicateClient;
}

const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');
const ETH_TRANSFER_LOG_ADDRESS = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const SIMULATED_SENDER_BALANCE = 2n ** 128n;

export class Screener {
  private constructor(
    private readonly l1: PublicClient<Transport, Chain>,
    private readonly sender: Address,
    private readonly checks: ScreenerChecks,
  ) {}

  static async create(l1: PublicClient<Transport, Chain>, sender: Address, checks: ScreenerChecks): Promise<Screener> {
    const screener = new Screener(l1, sender, checks);
    await screener.#checkRpc();
    return screener;
  }

  async findSanctioned(target: Address, tx: L1Tx): Promise<Address | undefined> {
    const { ofac, predicate } = this.checks;
    const logs = await this.#simulate(tx);
    const addresses = [...new Set([target, ...logAddresses(logs)].map(address => address.toLowerCase() as Address))];
    const listed = addresses.find(address => ofac?.isListed(address));
    if (listed || !predicate) {
      return listed;
    }
    const compliant = await Promise.all(addresses.map(address => predicate.isCompliant(address)));
    return addresses.find((_, i) => !compliant[i]);
  }

  async #checkRpc(): Promise<void> {
    const transfer = { to: zeroAddress, data: '0x', value: 1n, gas: 100_000n } as const;
    const fees = await this.l1.estimateFeesPerGas();
    try {
      const logs = await this.#simulate({ ...transfer, ...fees });
      if (!logAddresses(logs).includes(zeroAddress)) {
        throw new Error('The simulation does not show ETH transfers');
      }
    } catch (err) {
      throw new Error('Sanctions screening needs an L1 RPC that supports eth_simulateV1', { cause: err });
    }
  }

  async #simulate(tx: L1Tx & { value?: bigint }): Promise<Log[]> {
    const [block] = await this.l1.simulateBlocks({
      blocks: [
        {
          calls: [{ from: this.sender, ...tx }],
          stateOverrides: [{ address: this.sender, balance: SIMULATED_SENDER_BALANCE }],
        },
      ],
      traceTransfers: true,
      validation: true,
    });
    const [{ status, logs }] = block.calls;
    if (status !== 'success' || !logs) {
      throw new Error('The L1 transaction fails in a simulation');
    }
    return logs;
  }
}

function logAddresses(logs: Log[]): Address[] {
  const addresses: Address[] = [];
  for (const { address, topics } of logs) {
    if (address.toLowerCase() !== ETH_TRANSFER_LOG_ADDRESS) {
      addresses.push(address);
    }
    const [selector, from, to, ...rest] = topics;
    if (selector === TRANSFER_TOPIC && from && to && rest.length === 0) {
      addresses.push(slice(from, 12), slice(to, 12));
    }
  }
  return addresses;
}
