import { TxHash } from '@aztec-labs/stdlib/tx';

import type { RelayRequest } from '@aztec-relay/relay-lib';

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Hex } from 'viem';

export interface RequestRecord {
  request: RelayRequest;
  l2TxHash: TxHash;
}

export interface ExecutedRecord extends RequestRecord {
  l1TxHash: Hex;
}

export interface RelayerState {
  executed: ExecutedRecord[];
  coveredTips: RequestRecord[];
}

interface StoredRecord {
  request: { [K in keyof RelayRequest]: RelayRequest[K] extends bigint ? string : RelayRequest[K] };
  l2TxHash: string;
}

interface StoredState {
  executed: (StoredRecord & { l1TxHash: Hex })[];
  coveredTips: StoredRecord[];
}

export function loadState(path: string): RelayerState {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { executed: [], coveredTips: [] };
    }
    throw err;
  }
  const { executed, coveredTips } = JSON.parse(json) as StoredState;
  return {
    executed: executed.map(record => ({ ...toRequestRecord(record), l1TxHash: record.l1TxHash })),
    coveredTips: coveredTips.map(toRequestRecord),
  };
}

// The caller broadcasts once this returns, so the file must be on the disk by then. The rename replaces the file
// whole, and the flushes before and after it make a power loss leave either the old file or the new one.
export function saveState(path: string, { executed, coveredTips }: RelayerState): void {
  // The caller's entries carry more than a record, and only the record goes in the file.
  const stored = {
    executed: executed.map(({ request, l2TxHash, l1TxHash }) => ({ request, l2TxHash, l1TxHash })),
    coveredTips: coveredTips.map(({ request, l2TxHash }) => ({ request, l2TxHash })),
  };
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

function toRequestRecord({ request, l2TxHash }: StoredRecord): RequestRecord {
  return {
    request: {
      app: request.app,
      target: request.target,
      selector: request.selector,
      argsHash: request.argsHash,
      argsLen: request.argsLen,
      hasPrecondition: request.hasPrecondition,
      gasLimit: BigInt(request.gasLimit),
      maxAztecPerGas: BigInt(request.maxAztecPerGas),
      maxPriorityAztecPerGas: BigInt(request.maxPriorityAztecPerGas),
      relayTip: BigInt(request.relayTip),
      deadline: BigInt(request.deadline),
      latencyTip: BigInt(request.latencyTip),
      latencyDeadline: BigInt(request.latencyDeadline),
      salt: request.salt,
    },
    l2TxHash: TxHash.fromString(l2TxHash),
  };
}
