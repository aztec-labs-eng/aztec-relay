import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';

import { type Address, type Hex, bytesToHex } from 'viem';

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

export function requestMessageLeaf(requestId: Hex, domain: MessageDomain): Fr {
  return computeL2ToL1MessageHash({
    l2Sender: domain.ledger,
    l1Recipient: EthAddress.fromString(domain.vault),
    content: Fr.fromHexString(requestId),
    rollupVersion: new Fr(domain.rollupVersion),
    chainId: new Fr(domain.chainId),
  });
}
