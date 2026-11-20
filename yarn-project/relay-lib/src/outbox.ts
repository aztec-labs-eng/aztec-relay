import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';

import { type Address, type Hex, bytesToHex, concatHex, numberToHex, size } from 'viem';

export interface OutboxWitness {
  epoch: bigint;
  numCheckpointsInEpoch: bigint;
  leafIndex: bigint;
  path: Hex[];
}

export interface MessageDomain {
  ledger: AztecAddress;
  vault: Address;
  rollupVersion: bigint;
  chainId: bigint;
}

export function toOutboxWitness(witness: L2ToL1MembershipWitness): OutboxWitness {
  return {
    epoch: BigInt(witness.epochNumber),
    numCheckpointsInEpoch: BigInt(witness.numCheckpointsInEpoch),
    leafIndex: witness.leafIndex,
    path: witness.siblingPath.toBufferArray().map(node => bytesToHex(node)),
  };
}

// The Outbox leaf of the message that the ledger sends to the vault for a request.
export function requestMessageLeaf(requestId: Hex, domain: MessageDomain): Fr {
  return computeL2ToL1MessageHash({
    l2Sender: domain.ledger,
    l1Recipient: EthAddress.fromString(domain.vault),
    content: Fr.fromHexString(requestId),
    rollupVersion: new Fr(domain.rollupVersion),
    chainId: new Fr(domain.chainId),
  });
}

// The calldata that a relayer appends for a request with an Outbox message: the witness as the last four arguments
// `(uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, bytes32[] path)` of the call. `prefix` must be a
// selector followed by static arguments only.
export function outboxSuffix(prefix: Hex, witness: OutboxWitness): Hex {
  const staticArgs = size(prefix) - 4;
  if (staticArgs < 0 || staticArgs % 32 !== 0) {
    throw new Error('The calldata of a request with an Outbox message must be a selector and 32-byte arguments.');
  }
  const word = (value: bigint | number) => numberToHex(value, { size: 32 });
  return concatHex([
    word(witness.epoch),
    word(witness.numCheckpointsInEpoch),
    word(witness.leafIndex),
    word(staticArgs + 4 * 32),
    word(witness.path.length),
    ...witness.path,
  ]);
}
