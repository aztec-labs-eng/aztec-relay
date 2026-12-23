import type { PublicClient } from 'viem';

// The window is about 24 hours, 7,200 blocks at 12 s. Geth and the common RPC providers serve at most 1,024 blocks per
// `eth_feeHistory` call, so the window is the 7 full calls closest to a day: 7,168 blocks, about 23.9 hours.
const MAX_FEE_HISTORY_BLOCKS = 1024n;
const CLAIM_BASE_FEE_BLOCKS = 7n * MAX_FEE_HISTORY_BLOCKS;
const CLAIM_BASE_FEE_PERCENTILE = 10;

/**
 * Returns the 10th percentile, in wei, of the base fees of the last 7 × 1,024 L1 blocks (about 24 hours), or of the
 * ones that the chain has and the node serves.
 */
export async function claimBaseFee(l1: Pick<PublicClient, 'getBlockNumber' | 'getFeeHistory'>): Promise<bigint> {
  const latest = await l1.getBlockNumber();
  const newestBlocks: bigint[] = [];
  for (let newest = latest; newest >= 0n && newest > latest - CLAIM_BASE_FEE_BLOCKS; newest -= MAX_FEE_HISTORY_BLOCKS) {
    newestBlocks.push(newest);
  }
  const histories = await Promise.allSettled(
    newestBlocks.map(blockNumber =>
      l1.getFeeHistory({ blockCount: Number(MAX_FEE_HISTORY_BLOCKS), blockNumber, rewardPercentiles: [] }),
    ),
  );
  if (histories[0].status === 'rejected') {
    throw histories[0].reason;
  }
  const baseFees = histories
    .flatMap(history => (history.status === 'fulfilled' ? history.value.baseFeePerGas.slice(0, -1) : []))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return baseFees[Math.floor((baseFees.length * CLAIM_BASE_FEE_PERCENTILE) / 100)];
}
