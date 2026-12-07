import { TxHash } from '@aztec-labs/stdlib/tx';

import type { RelayRequest } from '@aztec-relay/relay-lib';

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Address, Hex } from 'viem';

export interface ExecutedRecord {
  request: RelayRequest;
  l2TxHash: TxHash;
  l1TxHash: Hex;
}

interface StoredRecord {
  request: Record<keyof RelayRequest, string>;
  l2TxHash: string;
  l1TxHash: Hex;
}

export function loadExecuted(path: string): ExecutedRecord[] {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  return (JSON.parse(json) as StoredRecord[]).map(({ request, l2TxHash, l1TxHash }) => ({
    request: {
      app: request.app as Hex,
      target: request.target as Address,
      selector: Number(request.selector),
      calldataHash: request.calldataHash as Hex,
      gasLimit: BigInt(request.gasLimit),
      maxAztecPerGas: BigInt(request.maxAztecPerGas),
      relayTip: BigInt(request.relayTip),
      deadline: BigInt(request.deadline),
      latencyTip: BigInt(request.latencyTip),
      latencyDeadline: BigInt(request.latencyDeadline),
      salt: request.salt as Hex,
    },
    l2TxHash: TxHash.fromString(l2TxHash),
    l1TxHash,
  }));
}

// The caller broadcasts once this returns, so the file must be on the disk by then. The rename replaces the file
// whole, and the flushes before and after it make a power loss leave either the old file or the new one.
export function saveExecuted(path: string, records: ExecutedRecord[]): void {
  // The caller's entries carry more than a record, and only the record goes in the file.
  const stored = records.map(({ request, l2TxHash, l1TxHash }) => ({ request, l2TxHash, l1TxHash }));
  const json = JSON.stringify(stored, (_, value) => (typeof value === 'bigint' ? value.toString() : value));
  const temp = `${path}.tmp`;
  const file = openSync(temp, 'w');
  try {
    writeFileSync(file, json);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temp, path);
  const dir = openSync(dirname(path), 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}
