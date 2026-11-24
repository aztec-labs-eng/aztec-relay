import { RollupAbi } from '@aztec-foundation/l1-artifacts';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { retryUntil } from '@aztec-labs/foundation/retry';

import { RelayVaultAbi } from '@aztec-relay/l1-contracts';
import { computeRequestId, maxCost, toRelayRequest } from '@aztec-relay/relay-lib';
import type { Relayer } from '@aztec-relay/relayer';

import { isAddressEqual } from 'viem';

import { EXIT_AMOUNT, prepareExit } from './test_utils/exit.js';
import { RelaySetup } from './test_utils/relay_setup.js';

const TIMEOUT = 900_000;
const DEPOSIT = 400n * 10n ** 18n;

describe('relay with a prover node', () => {
  let t: RelaySetup;
  let relayer: Relayer | undefined;

  beforeAll(async () => {
    t = await RelaySetup.create({ prover: true });
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await t?.teardown();
  });

  it(
    'latency tip',
    async () => {
      const { exit, authwit, params: exitParams, recipientBalance } = await prepareExit(t);
      const amount = await t.proofLatencyTip();
      await t.deposit(DEPOSIT + amount);

      const node = await t.startProverNode();
      relayer = t.startRelayer({ prover: { node, provingCostPerCheckpoint: 0n, provingSeconds: 60n } });
      const relayerBalance = await t.aztecBalance(t.relayerAddress);
      const ledgerBalance = await t.ledgerBalance();

      const time = await t.l1Time();
      const params = {
        ...exitParams,
        maxAztecPerGas: 2n * (await t.aztecPerGas()),
        deadline: time + 3600n,
        latencyTip: amount,
        latencyDeadline: time + 3600n,
      };
      await new BatchCall(t.context.wallet, [exit, t.requestRelayCall(params)]).send({
        from: t.app,
        authWitnesses: [authwit],
      });
      const request = toRelayRequest(t.app, params);
      const requestId = computeRequestId(request);
      expect(await t.ledgerBalance()).toEqual(ledgerBalance - maxCost(request));

      await retryUntil(async () => (await recipientBalance()) === EXIT_AMOUNT, 'exit executed', 600, 2);

      const [proven] = await t.l1.getContractEvents({
        address: t.context.deployL1ContractsValues.l1ContractAddresses.rollupAddress.toString(),
        abi: RollupAbi,
        eventName: 'L2ProofVerified',
        args: { proverId: t.relayerAddress },
        fromBlock: 0n,
      });
      const { to } = await t.l1.getTransaction({ hash: proven.transactionHash });
      expect(isAddressEqual(to!, t.timestamper)).toBe(true);

      const tipClaimed = async () => {
        const [claimed] = await t.l1.getContractEvents({
          address: t.vault,
          abi: RelayVaultAbi,
          eventName: 'LatencyTipClaimed',
          args: { requestId, prover: t.relayerAddress },
          fromBlock: 0n,
        });
        return claimed;
      };
      const { args: tipArgs } = await retryUntil(tipClaimed, 'latency tip claimed', 120, 2);
      expect(tipArgs.amount).toEqual(amount);
      const [claimed] = await t.l1.getContractEvents({
        address: t.vault,
        abi: RelayVaultAbi,
        eventName: 'Claimed',
        args: { requestId, relayer: t.relayerAddress },
        fromBlock: 0n,
      });
      expect(await t.aztecBalance(t.relayerAddress)).toEqual(relayerBalance + claimed.args.payment! + amount);
    },
    TIMEOUT,
  );
});
