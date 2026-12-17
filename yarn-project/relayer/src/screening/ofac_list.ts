import { createLogger } from '@aztec-labs/foundation/log';

import type { Address } from 'viem';

const OFAC_LIST_URL = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML';
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 60_000;
const LISTED_ADDRESS =
  /<idType>\s*Digital Currency Address - [^<]*<\/idType>\s*<idNumber>\s*(0x[0-9a-f]{40})\s*<\/idNumber>/gi;

export class OfacList {
  private readonly log = createLogger('aztec-relay:ofac-list');
  private addresses = new Set<string>();

  private constructor(private readonly url: string) {}

  static async start(url = OFAC_LIST_URL): Promise<OfacList> {
    const list = new OfacList(url);
    await list.#load().catch(err => {
      throw new Error(`Cannot load OFAC's sanctions list from ${url}`, { cause: err });
    });
    setInterval(() => void list.#refresh(), REFRESH_INTERVAL_MS).unref();
    return list;
  }

  isListed(address: Address): boolean {
    return this.addresses.has(address.toLowerCase());
  }

  async #load(): Promise<void> {
    this.addresses = await fetchAddresses(this.url);
    this.log.info(`Loaded OFAC's sanctions list with ${this.addresses.size} Ethereum addresses`);
  }

  async #refresh(): Promise<void> {
    try {
      await this.#load();
    } catch (err) {
      this.log.error(`Cannot refresh OFAC's sanctions list from ${this.url}, so the relayer keeps the last one`, err);
    }
  }
}

async function fetchAddresses(url: string): Promise<Set<string>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`The download returned ${response.status}`);
  }
  const xml = await response.text();
  const addresses = new Set([...xml.matchAll(LISTED_ADDRESS)].map(([, address]) => address.toLowerCase()));
  if (addresses.size === 0 || !xml.trimEnd().endsWith('</sdnList>')) {
    throw new Error('The download is not a complete list');
  }
  return addresses;
}
