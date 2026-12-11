import { type Hex, encodeAbiParameters, keccak256, zeroHash } from 'viem';

export interface ReceiptWitness {
  slot: bigint;
  batch: bigint;
  gasUsed: bigint;
  leafIndex: bigint;
  path: Hex[];
}

export function receiptLeaf(requestId: Hex, gasUsed: bigint): Hex {
  return keccak256(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [requestId, gasUsed])));
}

// Mirrors `RelayLib.merkleRoot`: the tree is padded to a power of two, and a node past the live count is zero.
export function receiptTree(leaves: Hex[]): { root: Hex; paths: Hex[][] } {
  if (leaves.length === 0) {
    throw new Error('A receipt tree needs at least one leaf.');
  }
  const paths: Hex[][] = leaves.map(() => []);
  let level = leaves;
  for (let depth = 0; level.length > 1; depth++) {
    for (let i = 0; i < leaves.length; i++) {
      paths[i].push(level[(i >> depth) ^ 1] ?? zeroHash);
    }
    const next: Hex[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(
        keccak256(
          encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [level[i], level[i + 1] ?? zeroHash]),
        ),
      );
    }
    level = next;
  }
  return { root: level[0], paths };
}
