import type { PublicClient } from 'viem';
import { foundry } from 'viem/chains';

// The window is about 24 hours, 7,200 blocks at 12 s. Geth and the common RPC providers serve at most 1,024 blocks per
// `eth_feeHistory` call, so the window is the 7 full calls closest to a day: 7,168 blocks, about 23.9 hours.
const MAX_FEE_HISTORY_BLOCKS = 1024n;
const CLAIM_BASE_FEE_BLOCKS = 7n * MAX_FEE_HISTORY_BLOCKS;
const CLAIM_BASE_FEE_PERCENTILE = 10;

/**
 * Returns the 10th percentile, in wei, of the base fees of the last 7 × 1,024 L1 blocks (about 24 hours), or of every
 * block on a shorter chain. An anvil keeps only 2,048 blocks of fee history, so its window is the last 1,024. Throws if
 * the node does not serve the whole window.
 */
export async function claimBaseFee(
  l1: Pick<PublicClient, 'getBlockNumber' | 'getChainId' | 'getFeeHistory'>,
): Promise<bigint> {
  const [latest, chainId] = await Promise.all([l1.getBlockNumber(), l1.getChainId()]);
  const window = chainId === foundry.id ? MAX_FEE_HISTORY_BLOCKS : CLAIM_BASE_FEE_BLOCKS;
  const blocks = latest + 1n < window ? latest + 1n : window;
  const baseFees: bigint[] = [];
  for (let newest = latest; newest > latest - blocks; newest -= MAX_FEE_HISTORY_BLOCKS) {
    const { baseFeePerGas } = await l1.getFeeHistory({
      blockCount: Number(MAX_FEE_HISTORY_BLOCKS),
      blockNumber: newest,
      rewardPercentiles: [],
    });
    baseFees.push(...baseFeePerGas.slice(0, -1));
  }
  if (BigInt(baseFees.length) !== blocks) {
    throw new Error(`The L1 node serves the base fees of ${baseFees.length} of the last ${blocks} blocks`);
  }
  baseFees.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return baseFees[Math.floor((baseFees.length * CLAIM_BASE_FEE_PERCENTILE) / 100)];
}
