// A later `claim` of one request costs up to about 120k gas alone, and less in a batch. Only the first claim of an app
// or of a relayer costs more.
export const CLAIM_GAS_ALLOWANCE = 120_000n;
export const LATENCY_TIP_GAS_ALLOWANCE = 100_000n;
export const PROOF_BASE_GAS = 1_500_000n;
export const PROOF_GAS_PER_CHECKPOINT = 37_000n;
