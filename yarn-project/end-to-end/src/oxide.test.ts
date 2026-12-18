import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';

import { MockSweeperAbi, OxideWithdrawerAbi, OxideWithdrawerBytecode } from '@aztec-relay/l1-contracts';
import { OXIDE_WITHDRAW_SELECTOR, createOxide, encodeWithdrawArgs } from '@aztec-relay/oxide';
import { type RelayRequest, type RelayRequestParams, splitCalldata, toRelayRequest } from '@aztec-relay/relay-lib';
import { OfacList, type Relayer, Screener } from '@aztec-relay/relayer';

import type { Portal } from '@oxide/end-to-end/dest/src/test_utils/portal/portal.js';
import { PortalFactory } from '@oxide/end-to-end/dest/src/test_utils/portal/portal_factory.js';
import { installSelfExecutor, selfExecutorCall } from '@oxide/end-to-end/dest/src/test_utils/portal/self_executor.js';
import { RollupSetup } from '@oxide/end-to-end/dest/src/test_utils/rollup/rollup_setup.js';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import { toOutboxWithdrawal } from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import { randomBytes } from 'node:crypto';
import { type Address, encodeFunctionData, parseGwei, slice, toHex } from 'viem';

import { OxideEnclave } from './test_utils/oxide_enclave.js';
import { RELAY_TIP, RelaySetup } from './test_utils/relay_setup.js';

const RELAY_DEPOSIT = 2_000n * 10n ** 18n;
const TOKEN_DEPOSIT = 100n * 10n ** 18n;
const WITHDRAWAL = 10n ** 18n;
const WITHDRAW_GAS_LIMIT = 300_000n;
const SWEEP_GAS_LIMIT = 100_000n;
const LOW_FEE_BLOCKS = 10;

async function lowerL1PriorityFee(rollup: RollupSetup) {
  const { l1Client } = rollup.context.deployL1ContractsValues;
  for (let i = 0; i < LOW_FEE_BLOCKS; i++) {
    const hash = await l1Client.sendTransaction({
      to: l1Client.account.address,
      maxFeePerGas: parseGwei('2'),
      maxPriorityFeePerGas: parseGwei('1'),
    });
    await l1Client.waitForTransactionReceipt({ hash });
  }
}

describe('oxide', () => {
  let t: RelaySetup;
  let enclave: OxideEnclave;
  let portal: Portal;
  let withdrawer: Address;
  let relayer: Relayer | undefined;

  beforeAll(async () => {
    process.env.L1_PRIORITY_FEE_BUMP_PERCENTAGE = '0';
    const rollup = await RollupSetup.create();
    await lowerL1PriorityFee(rollup);
    t = await RelaySetup.create({ context: rollup.context });
    enclave = await OxideEnclave.start();
    portal = await new PortalFactory(rollup).deployPortal({ mintAmount: TOKEN_DEPOSIT, signer: enclave.signer });
    withdrawer = (await deployL1Contract(t.l1, OxideWithdrawerAbi, OxideWithdrawerBytecode)).address.toString();
    await portal.depositAndStore(t.app, TOKEN_DEPOSIT);
    await t.deposit(RELAY_DEPOSIT);
  });

  afterAll(async () => {
    enclave.stop();
    await t.teardown();
  });

  afterEach(async () => {
    await relayer?.stop();
    relayer = undefined;
    enclave.down = false;
  });

  const startRelayer = (screener?: Screener) =>
    t.startRelayer({
      screener,
      oxide: createOxide({
        enclaveUrl: enclave.url,
        withdrawer,
        node: t.context.aztecNode,
        l1: t.relayerL1,
      }),
    });

  const requestParams = async () => ({
    gasLimit: WITHDRAW_GAS_LIMIT,
    ...(await t.maxAztecFeesPerGas()),
    relayTip: RELAY_TIP,
    deadline: (await t.l1Time()) + 600n,
    latencyTip: 0n,
    latencyDeadline: 0n,
    salt: Fr.random().toString(),
  });

  const withdraw = async (recipient = EthAddress.random()) => {
    await installSelfExecutor(t.context.cheatCodes.eth, recipient);
    const { executor, userPayload, relayerPayload } = selfExecutorCall(recipient);
    const params = await requestParams();
    let request: RelayRequest | undefined;
    const { receipt } = await portal
      .prebuiltOps({
        kind: 'withdraw',
        from: t.app,
        executor,
        userPayload,
        amount: WITHDRAWAL,
        proverTip: 0n,
        buildFinalizationRequestCall: finalizationData => {
          const relayParams = {
            ...params,
            target: withdrawer,
            selector: OXIDE_WITHDRAW_SELECTOR,
            args: encodeWithdrawArgs({ portal: portal.portal.address.toString(), finalizationData, relayerPayload }),
            preconditionMessage: computeWithdrawMessageHash(
              portal.portalDomain,
              toOutboxWithdrawal(finalizationData),
            ).toString(),
          };
          request = toRelayRequest(t.app, relayParams);
          return t.requestRelayCall(relayParams);
        },
      })
      .submit(t.app);
    await t.prove(receipt);
    return { balance: () => portal.getPublicTokenBalance(recipient), request: request! };
  };

  it('pays out a withdrawal that takes one L2 tx', async () => {
    relayer = startRelayer();
    const relayerBalance = await t.aztecBalance(t.relayerAddress);
    const { balance, request } = await withdraw();

    await retryUntil(async () => (await balance()) === WITHDRAWAL, 'withdrawal paid out', 60, 0.5);
    await t.expectPaidGasToCoverTransaction(request);
    await retryUntil(
      async () => (await t.aztecBalance(t.relayerAddress)) > relayerBalance + RELAY_TIP,
      'paid',
      60,
      0.5,
    );
  });

  it('drops a withdrawal to a sanctioned address', async () => {
    const listed = EthAddress.random();
    const sdnList = `<sdnList><sdnEntry><idList><id>
      <idType>Digital Currency Address - ETH</idType>
      <idNumber>${listed.toString()}</idNumber>
    </id></idList></sdnEntry></sdnList>`;
    const ofac = await OfacList.start(`data:text/xml,${encodeURIComponent(sdnList)}`);
    relayer = startRelayer(await Screener.create(t.relayerL1, t.relayerAddress, { ofac }));
    const { balance: listedBalance } = await withdraw(listed);
    const { balance: otherBalance } = await withdraw();

    await retryUntil(async () => (await otherBalance()) === WITHDRAWAL, 'other withdrawal paid out', 60, 0.5);
    await sleep(3000);
    expect(await listedBalance()).toEqual(0n);
  });

  it('runs other requests while the enclave is down', async () => {
    enclave.down = true;
    relayer = startRelayer();
    const { balance } = await withdraw();
    const sweep: RelayRequestParams = {
      ...(await requestParams()),
      target: t.sweeper,
      ...splitCalldata(
        encodeFunctionData({ abi: MockSweeperAbi, functionName: 'sweep', args: [toHex(randomBytes(32))] }),
      ),
      gasLimit: SWEEP_GAS_LIMIT,
    };
    await t.requestRelay(sweep);

    await retryUntil(
      () =>
        t.l1.readContract({
          address: t.sweeper,
          abi: MockSweeperAbi,
          functionName: 'swept',
          args: [slice(sweep.args, 0, 32)],
        }),
      'sweep executed',
      60,
      0.5,
    );
    expect(await balance()).toEqual(0n);

    enclave.down = false;
    await retryUntil(async () => (await balance()) === WITHDRAWAL, 'withdrawal paid out', 60, 0.5);
  });
});
