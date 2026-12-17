import type { Address } from 'viem';

export interface PredicateConfig {
  apiKey: string;
  verificationHash: string;
  chain: string;
  url?: string;
}

const PREDICATE_URL = 'https://api.predicate.io';
const REQUEST_TIMEOUT_MS = 5_000;

export class PredicateClient {
  constructor(private readonly config: PredicateConfig) {}

  async isCompliant(address: Address): Promise<boolean> {
    const { apiKey, verificationHash, chain, url = PREDICATE_URL } = this.config;
    const response = await fetch(`${url}/v2/attestation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      // eslint-disable-next-line camelcase
      body: JSON.stringify({ verification_hash: verificationHash, from: address, chain }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(err => {
      throw new Error(`Predicate does not answer: ${String(err)}`);
    });
    if (!response.ok) {
      throw new Error(`Predicate returned ${response.status}`);
    }
    const body = (await response.json()) as { is_compliant?: unknown };
    if (typeof body.is_compliant !== 'boolean') {
      throw new Error('Predicate returned no verdict');
    }
    return body.is_compliant;
  }
}
