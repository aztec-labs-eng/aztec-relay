import { Fr } from '@aztec-labs/aztec.js/fields';
import { retryUntil } from '@aztec-labs/foundation/retry';

import { MockSweeperAbi, RelayVaultV2Abi } from '@aztec-relay/l1-contracts';
import { type RelayRequestParams, splitCalldata, toOutboxWitness, v2RequestMessageLeaf } from '@aztec-relay/relay-lib';
import type { RelayerV2 } from '@aztec-relay/relayer';

import { randomBytes } from 'node:crypto';
import { encodeFunctionData, slice, toHex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { RELAY_TIP, RelayV2Setup, SETTLE_WINDOW, type SentV2Request } from './test_utils/relay_v2_setup.js';

const DEPOSIT = 400n * 10n ** 18n;
const SWEEP_GAS_LIMIT = 100_000n;

describe('relay v2', () => {
  let t: RelayV2Setup;
  let relayer: RelayerV2 | undefined;

  beforeAll(async () => {
    t = await RelayV2Setup.create();
  });

  afterAll(async () => {
    await t.teardown();
  });

  beforeEach(async () => {
    await t.deposit(DEPOSIT);
  });

  afterEach(async () => {
    await relayer?.stop();
    relayer = undefined;
  });

  const sweepParams = async (overrides: Partial<RelayRequestParams> = {}): Promise<RelayRequestParams> => ({
    target: t.sweeper,
    ...splitCalldata(
      encodeFunctionData({ abi: MockSweeperAbi, functionName: 'sweep', args: [toHex(randomBytes(32))] }),
    ),
    gasLimit: SWEEP_GAS_LIMIT,
    maxAztecPerGas: 2n * (await t.aztecPerGas()),
    relayTip: RELAY_TIP,
    deadline: (await t.l1Time()) + 600n,
    latencyTip: 0n,
    latencyDeadline: 0n,
    salt: Fr.random().toString(),
    ...overrides,
  });

  const isSwept = (params: RelayRequestParams) =>
    t.l1.readContract({
      address: t.sweeper,
      abi: MockSweeperAbi,
      functionName: 'swept',
      args: [slice(params.args, 0, 32)],
    });

  it('runs requests in one batch, settles them by epoch and withdraws', async () => {
    const withdrawTo = privateKeyToAddress(toHex(randomBytes(32)));
    const remainder = await t.vaultRead('remainders', t.app.toString());
    const sent: SentV2Request[] = [];
    for (let i = 0; i < 2; i++) {
      sent.push(await t.requestRelay(await sweepParams()));
    }
    expect(sent[1].seq).toEqual(sent[0].seq + 1n);
    const batches = await t.executorBatches();

    relayer = t.startRelayer(withdrawTo);
    for (const { params } of sent) {
      await retryUntil(() => isSwept(params), 'request executed', 60, 0.5);
    }
    expect(await t.executorBatches()).toEqual(batches + 1);
    expect(await t.vaultRead('isSpent', sent[0].seq)).toBe(false);

    await t.prove(sent[1].receipt);
    for (const { seq } of sent) {
      await retryUntil(() => t.vaultRead('isSpent', seq), 'request settled', 60, 0.5);
    }
    expect(await t.vaultRead('remainders', t.app.toString())).toBeGreaterThan(remainder);
    await retryUntil(async () => (await t.aztecBalance(withdrawTo)) > 0n, 'withdrawn', 60, 0.5);
    expect(await t.vaultRead('balances', t.relayerAddress)).toEqual(0n);
    expect(await t.aztecBalance(withdrawTo)).toBeGreaterThanOrEqual(2n * RELAY_TIP);
  });

  it('refunds a request that nobody ran after the settle window', async () => {
    const sent = await t.requestRelay(await sweepParams());
    await t.prove(sent.receipt);
    const witness = await t.context.aztecNode.getL2ToL1MembershipWitness(
      sent.receipt.txHash,
      v2RequestMessageLeaf(sent.id, sent.seq, t.domain),
    );
    const outbox = toOutboxWitness(witness!);
    const refund = {
      address: t.vault,
      abi: RelayVaultV2Abi,
      functionName: 'refund',
      args: [sent.request, sent.seq, outbox.epoch, outbox.numCheckpointsInEpoch, outbox.leafIndex, outbox.path],
    } as const;
    await expect(t.l1.simulateContract(refund)).rejects.toThrow(/RefundTooEarly/);

    await t.warpL1To(sent.request.deadline + SETTLE_WINDOW + 1n);
    const before = await t.vaultRead('remainders', t.app.toString());
    await t.sendL1(await t.l1.writeContract(refund));
    expect(await t.vaultRead('isRefunded', sent.seq)).toBe(true);
    expect((await t.vaultRead('remainders', t.app.toString())) - before).toEqual(
      sent.request.gasLimit * sent.request.maxAztecPerGas + sent.request.relayTip,
    );
    expect(await isSwept(sent.params)).toBe(false);
  });
});
