import type { RelayRequest, V2Outcome, V2Receipt } from '@aztec-relay/relay-lib';

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Hex } from 'viem';

export interface ExecutedV2Record {
  id: Hex;
  request: RelayRequest;
  seq: bigint;
  l2TxHash: string;
  l1TxHash: Hex;
  receipt?: V2Receipt;
  batch?: { app: Hex; outcome: V2Outcome }[];
}

const BIGINT = '$bigint';

export function loadExecutedV2(path: string): ExecutedV2Record[] {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  return JSON.parse(json, (_, value) =>
    value !== null && typeof value === 'object' && typeof value[BIGINT] === 'string' ? BigInt(value[BIGINT]) : value,
  ) as ExecutedV2Record[];
}

export function saveExecutedV2(path: string, records: readonly ExecutedV2Record[]): void {
  const json = JSON.stringify(records, (_, value) =>
    typeof value === 'bigint' ? { [BIGINT]: value.toString() } : value,
  );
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
