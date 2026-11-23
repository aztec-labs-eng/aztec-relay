import { OutboxAbi, TestERC20Abi, TestERC20Bytecode, TokenPortalAbi } from '@aztec-foundation/l1-artifacts';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { mintTokensToPrivate } from '@aztec-labs/end-to-end/fixtures/token_utils.js';
import { deployAndInitializeTokenAndBridgeContracts } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';

import { MockSweeperAbi, RelayExecutorAbi, RelayVaultAbi } from '@aztec-relay/l1-contracts';
import {
  RELAY_CALLDATA_SIZES,
  type RelayRequestParams,
  computeRequestId,
  gasPayment,
  maxCost,
  maxGasPayment,
  receiptLeaf,
  receiptTree,
} from '@aztec-relay/relay-lib';
import { FlashbotsSubmitter, type Relayer, loadExecuted } from '@aztec-relay/relayer';

import { randomBytes } from 'node:crypto';
import {
  type Hex,
  concat,
  custom,
  encodeFunctionData,
  keccak256,
  parseEventLogs,
  slice,
  toFunctionSelector,
  toHex,
} from 'viem';

import { CLAIM_WINDOW, L1_POLLING_INTERVAL_MS, RelaySetup, type SentRequest } from './test_utils/relay_setup.js';

const DEPOSIT = 400n * 10n ** 18n;
// Covers what the gas payment does not: the relayer's overhead around the call, its claim, and its priority fee.
const TIP = 100n * 10n ** 18n;
const SWEEP_GAS_LIMIT = 100_000n;
const EXIT_GAS_LIMIT = 300_000n;
const EXIT_AMOUNT = 1000n;

describe('relay', () => {
  let t: RelaySetup;
  let relayer: Relayer | undefined;

  beforeAll(async () => {
    t = await RelaySetup.create();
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

  const randomField = () => Fr.random().toString();

  const sweepParams = async (overrides: Partial<RelayRequestParams> = {}): Promise<RelayRequestParams> => ({
    target: t.sweeper,
    calldata: encodeFunctionData({ abi: MockSweeperAbi, functionName: 'sweep', args: [toHex(randomBytes(32))] }),
    gasLimit: SWEEP_GAS_LIMIT,
    maxAztecPerGas: 2n * (await t.aztecPerGas()),
    tip: TIP,
    deadline: (await t.l1Time()) + 600n,
    salt: randomField(),
    ...overrides,
  });

  const isSwept = (params: RelayRequestParams) =>
    t.l1.readContract({
      address: t.sweeper,
      abi: MockSweeperAbi,
      functionName: 'swept',
      args: [slice(params.calldata, 4, 36)],
    });

  const isClaimed = async (sent: SentRequest) =>
    (
      await t.l1.getContractEvents({
        address: t.vault,
        abi: RelayVaultAbi,
        eventName: 'Claimed',
        args: { requestId: sent.id, relayer: t.relayerAddress },
        fromBlock: 0n,
      })
    ).length > 0;

  const refund = async (sent: SentRequest) =>
    ({
      address: t.vault,
      abi: [...RelayVaultAbi, ...OutboxAbi],
      functionName: 'refund',
      args: [sent.request, await t.outboxWitness(sent.receipt.txHash, sent.id)],
    }) as const;

  it('sweep', async () => {
    relayer = t.startRelayer();
    const relayerBalance = await t.aztecBalance(t.relayerAddress);
    const remainder = await t.remainder();

    const sent = await t.requestRelay(await sweepParams());

    // The relayer runs the request once it is in a proposed block, before any proof.
    await retryUntil(() => isSwept(sent.params), 'request executed', 60, 0.5);
    expect(await t.context.aztecNode.getBlockNumber('proven')).toBeLessThan(sent.receipt.blockNumber!);
    expect(await t.aztecBalance(t.relayerAddress)).toEqual(relayerBalance);

    await t.prove(sent.receipt);
    await retryUntil(async () => (await t.aztecBalance(t.relayerAddress)) > relayerBalance, 'claimed', 60, 0.5);

    const [executed] = await t.l1.getContractEvents({
      address: t.executor,
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: sent.id },
      fromBlock: 0n,
    });
    const { baseFeePerGas } = await t.l1.getBlock({ blockNumber: executed.blockNumber });
    const gasCost = gasPayment(
      sent.request,
      executed.args.gasUsed!,
      baseFeePerGas!,
      await t.ethPerFeeAsset(executed.blockNumber),
    );
    expect(gasCost).toBeGreaterThan(0n);
    expect(gasCost).toBeLessThan(maxGasPayment(sent.request));
    expect(await t.aztecBalance(t.relayerAddress)).toEqual(relayerBalance + gasCost + sent.request.tip);
    expect(await t.remainder()).toEqual(remainder + maxGasPayment(sent.request) - gasCost);
  });

  it('every size', async () => {
    relayer = t.startRelayer();

    // Each request fills one calldata size: a `sweep` and random bytes after it, which the sweeper ignores. The tip
    // also pays for the calldata in the relayer's transaction: twice what a direct call with that calldata costs.
    const aztecPerGas = ((await t.l1.estimateFeesPerGas()).maxFeePerGas * 10n ** 12n) / (await t.ethPerFeeAsset());
    const requests: RelayRequestParams[] = [];
    for (const size of RELAY_CALLDATA_SIZES) {
      const params = await sweepParams({ deadline: (await t.l1Time()) + 3600n });
      const calldata = concat([params.calldata, toHex(randomBytes(size * 31 - 36))]);
      const calldataGas = await t.l1.estimateGas({ to: t.sweeper, data: calldata });
      requests.push({ ...params, calldata, tip: TIP + 2n * calldataGas * aztecPerGas });
    }
    await t.deposit(requests.reduce((sum, params) => sum + params.gasLimit * params.maxAztecPerGas + params.tip, 0n));

    const sent: SentRequest[] = [];
    for (const params of requests) {
      sent.push(await t.requestRelay(params));
    }
    await retryUntil(async () => (await Promise.all(requests.map(isSwept))).every(Boolean), 'executed', 120, 0.5);

    // A claim pays only for a receipt of the request's calldata hash, so the ledger and L1 hashed the same bytes.
    await t.prove(sent.at(-1)!.receipt);
    const claimed = () =>
      t.l1.getContractEvents({
        address: t.vault,
        abi: RelayVaultAbi,
        eventName: 'Claimed',
        args: { requestId: sent.map(({ id }) => id), relayer: t.relayerAddress },
        fromBlock: 0n,
      });
    await retryUntil(async () => (await claimed()).length === sent.length, 'claimed', 120, 0.5);
    for (const { args } of await claimed()) {
      const { request } = sent.find(({ id }) => id === args.requestId)!;
      expect(args.payment!).toBeGreaterThan(request.tip);
    }
  });

  it('dropped transaction', async () => {
    // The endpoint takes the first tx and never includes it, as Flashbots Protect does with a tx that would revert.
    const blockRange = 2;
    let dropped: { hash: Hex; block: bigint } | undefined;
    const endpoint = custom({
      request: async ({ method, params }: { method: string; params: [Hex] }) => {
        if (dropped === undefined) {
          dropped = { hash: keccak256(params[0]), block: await t.l1.getBlockNumber({ cacheTime: 0 }) };
          return dropped.hash;
        }
        return await t.l1.transport.request({ method, params });
      },
    });
    relayer = t.startRelayer({
      submitter: new FlashbotsSubmitter(t.relayerL1, t.relayerAccount, blockRange, endpoint, L1_POLLING_INTERVAL_MS),
    });
    const relayerBalance = await t.aztecBalance(t.relayerAddress);
    const nonce = await t.l1.getTransactionCount({ address: t.relayerAddress });

    const sent = await t.requestRelay(await sweepParams());
    const { hash, block } = await retryUntil(() => Promise.resolve(dropped), 'transaction sent', 60, 0.5);

    // Protect can include the tx up to block `block + 1 + blockRange`. Only after that block does the relayer give
    // the tx up and send the request again, at the same nonce.
    await retryUntil(
      async () => {
        await t.mineL1Block();
        return await isSwept(sent.params);
      },
      'request executed',
      60,
      0.5,
    );
    const [executed] = await t.l1.getContractEvents({
      address: t.executor,
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: sent.id },
      fromBlock: block,
    });
    expect(executed.transactionHash).not.toEqual(hash);
    expect(executed.blockNumber).toBeGreaterThan(block + 1n + BigInt(blockRange));
    expect(await t.l1.getTransactionCount({ address: t.relayerAddress })).toEqual(nonce + 1);

    await t.prove(sent.receipt);
    await retryUntil(async () => (await t.aztecBalance(t.relayerAddress)) > relayerBalance, 'claimed', 60, 0.5);
  });

  it('restart', async () => {
    const statePath = t.newStatePath();
    relayer = t.startRelayer({ statePath });
    const sent = await t.requestRelay(await sweepParams());
    await retryUntil(() => isSwept(sent.params), 'request executed', 60, 0.5);
    await relayer.stop();

    // The request is now in a proven block, so the scan cannot find it, and the claim can only come from the file.
    await t.prove(sent.receipt);
    relayer = t.startRelayer({ statePath });
    await retryUntil(() => isClaimed(sent), 'claimed', 60, 0.5);

    const executed = await t.l1.getContractEvents({
      address: t.executor,
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: sent.id },
      fromBlock: 0n,
    });
    expect(executed).toHaveLength(1);
  });

  it('stop in flight', async () => {
    // The endpoint holds the `executeBatch` tx, and the relayer stops while it waits for the tx.
    const statePath = t.newStatePath();
    let held: { raw: Hex; recorded: boolean } | undefined;
    const endpoint = custom({
      request: ({ params: [raw] }: { params: [Hex] }) => {
        const hash = keccak256(raw);
        held = { raw, recorded: loadExecuted(statePath).some(({ l1TxHash }) => l1TxHash === hash) };
        return Promise.resolve(hash);
      },
    });
    relayer = t.startRelayer({
      submitter: new FlashbotsSubmitter(t.relayerL1, t.relayerAccount, 100, endpoint, L1_POLLING_INTERVAL_MS),
      statePath,
    });
    const sent = await t.requestRelay(await sweepParams());
    const { raw, recorded } = await retryUntil(() => Promise.resolve(held), 'transaction sent', 60, 0.5);
    await relayer.stop();
    // The record was on disk when the endpoint received the tx.
    expect(recorded).toBe(true);

    // The tx lands after the stop.
    await t.sendL1(await t.l1.sendRawTransaction({ serializedTransaction: raw }));
    expect(await isSwept(sent.params)).toBe(true);
    await t.prove(sent.receipt);
    relayer = t.startRelayer({ statePath });
    await retryUntil(() => isClaimed(sent), 'claimed', 60, 0.5);
  });

  const prepareExit = async () => {
    const { wallet, deployL1ContractsValues } = t.context;
    const { address: underlying } = await deployL1Contract(t.l1, TestERC20Abi, TestERC20Bytecode, [
      'Underlying',
      'UND',
      t.l1.account.address,
    ]);
    const { token, bridge, tokenPortalAddress } = await deployAndInitializeTokenAndBridgeContracts(
      wallet,
      t.l1,
      deployL1ContractsValues.l1ContractAddresses.registryAddress,
      t.app,
      underlying,
    );
    const portal = tokenPortalAddress.toString();
    await t.sendL1(
      await t.l1.writeContract({
        address: underlying.toString(),
        abi: TestERC20Abi,
        functionName: 'mint',
        args: [portal, EXIT_AMOUNT],
      }),
    );
    await mintTokensToPrivate(token, t.app, t.app, EXIT_AMOUNT);
    const recipient = EthAddress.random();
    const recipientBalance = () =>
      t.l1.readContract({
        address: underlying.toString(),
        abi: TestERC20Abi,
        functionName: 'balanceOf',
        args: [recipient.toString()],
      });

    // The request carries the calldata of `withdraw` up to the Outbox witness, and names the exit's message as its
    // precondition message.
    const nonce = Fr.random();
    const authwit = await wallet.createAuthWit(t.app, {
      caller: bridge.address,
      action: token.methods.burn_private(t.app, EXIT_AMOUNT, nonce),
    });
    const exitLeaf = computeL2ToL1MessageHash({
      l2Sender: bridge.address,
      l1Recipient: tokenPortalAddress,
      content: sha256ToField([
        Buffer.from(toFunctionSelector('withdraw(address,uint256,address)').slice(2), 'hex'),
        recipient.toBuffer32(),
        new Fr(EXIT_AMOUNT).toBuffer(),
        EthAddress.ZERO.toBuffer32(),
      ]),
      rollupVersion: new Fr(t.domain.rollupVersion),
      chainId: new Fr(t.domain.chainId),
    });
    const withdraw = encodeFunctionData({
      abi: TokenPortalAbi,
      functionName: 'withdraw',
      args: [recipient.toString(), EXIT_AMOUNT, false, 0n, 0n, 0n, []],
    });
    const params: RelayRequestParams = {
      target: portal,
      calldata: slice(withdraw, 0, 4 + 3 * 32),
      preconditionMessage: exitLeaf.toString(),
      gasLimit: EXIT_GAS_LIMIT,
      maxAztecPerGas: 2n * (await t.aztecPerGas()),
      tip: TIP,
      deadline: (await t.l1Time()) + 600n,
      salt: randomField(),
    };
    const exit = bridge.methods.exit_to_l1_private(token.address, recipient, EXIT_AMOUNT, EthAddress.ZERO, nonce);
    return { exit, authwit, params, recipientBalance };
  };

  it('exit', async () => {
    const { exit, authwit, params, recipientBalance } = await prepareExit();

    // The exit and the request for its relay go in one tx.
    relayer = t.startRelayer();
    const relayerBalance = await t.aztecBalance(t.relayerAddress);
    const { receipt } = await new BatchCall(t.context.wallet, [exit, t.requestRelayCall(params)]).send({
      from: t.app,
      authWitnesses: [authwit],
    });

    // The exit needs its message in the Outbox, so the relayer waits for the proof.
    await sleep(3000);
    expect(await recipientBalance()).toEqual(0n);

    await t.prove(receipt);
    await retryUntil(async () => (await recipientBalance()) === EXIT_AMOUNT, 'exit executed', 60, 0.5);

    // One L1 transaction ran the exit and paid the relayer.
    const [claimed] = await t.l1.getContractEvents({
      address: t.vault,
      abi: RelayVaultAbi,
      eventName: 'Claimed',
      args: { relayer: t.relayerAddress },
      fromBlock: (await t.l1.getBlockNumber()) - 5n,
    });
    const claimReceipt = await t.l1.getTransactionReceipt({ hash: claimed.transactionHash });
    expect(parseEventLogs({ abi: RelayExecutorAbi, eventName: 'CallExecuted', logs: claimReceipt.logs })).toHaveLength(
      1,
    );
    expect(await t.aztecBalance(t.relayerAddress)).toEqual(relayerBalance + claimed.args.payment!);
    expect(claimed.args.payment!).toBeGreaterThan(TIP);
  });

  it('exit in another tx', async () => {
    const { exit, authwit, params, recipientBalance } = await prepareExit();

    // The exit goes in one tx. The request goes in the next, and names the exit's tx.
    const { receipt: exitReceipt } = await exit.send({ from: t.app, authWitnesses: [authwit] });
    relayer = t.startRelayer();
    const relayerBalance = await t.aztecBalance(t.relayerAddress);
    const sent = await t.requestRelay({ ...params, preconditionMessageTx: exitReceipt.txHash });

    await sleep(3000);
    expect(await recipientBalance()).toEqual(0n);

    await t.prove(sent.receipt);
    await retryUntil(async () => (await recipientBalance()) === EXIT_AMOUNT, 'exit executed', 60, 0.5);
    await retryUntil(async () => (await t.aztecBalance(t.relayerAddress)) > relayerBalance + TIP, 'paid', 60, 0.5);
  });

  it('refund', async () => {
    const balance = await t.ledgerBalance();
    const remainder = await t.remainder();

    // No relayer runs.
    const sent = await t.requestRelay(await sweepParams());
    expect(await t.ledgerBalance()).toEqual(balance - maxCost(sent.request));
    await t.prove(sent.receipt);

    await expect(t.l1.simulateContract(await refund(sent))).rejects.toThrow(/RefundTooEarly/);
    await t.warpL1To(sent.request.deadline + CLAIM_WINDOW + 1n);
    await t.sendL1(await t.l1.writeContract(await refund(sent)));
    expect(await t.remainder()).toEqual(remainder + maxCost(sent.request));

    const pushed = await t.sendL1(
      await t.l1.writeContract({
        address: t.vault,
        abi: RelayVaultAbi,
        functionName: 'pushRemainder',
        args: [t.app.toString()],
      }),
    );
    await t.credit(pushed);
    expect(await t.remainder()).toEqual(0n);
    expect(await t.ledgerBalance()).toEqual(balance + remainder);
    expect(await isSwept(sent.params)).toBe(false);
  });

  it('paid or refunded', async () => {
    // The test is the relayer here: it runs two requests in one batch, and claims only the first.
    const sent = [await t.requestRelay(await sweepParams()), await t.requestRelay(await sweepParams())];
    const executed = await t.sendL1(
      await t.l1.writeContract({
        address: t.executor,
        abi: RelayExecutorAbi,
        functionName: 'executeBatch',
        args: [
          sent.map(({ id, request, params }) => ({
            requestId: id,
            target: request.target,
            prefix: params.calldata,
            suffix: '0x' as const,
            gasLimit: request.gasLimit,
            deadline: request.deadline,
          })),
        ],
      }),
    );
    const gasUsed = parseEventLogs({ abi: RelayExecutorAbi, eventName: 'CallExecuted', logs: executed.logs }).map(
      log => log.args.gasUsed,
    );
    const { root, paths } = receiptTree(
      sent.map(({ id, request }, i) =>
        receiptLeaf(id, request.target, request.calldataHash, request.gasLimit, gasUsed[i]),
      ),
    );
    await t.prove(sent[1].receipt);
    const claim = async (i: number) =>
      ({
        address: t.vault,
        abi: [...RelayVaultAbi, ...OutboxAbi],
        functionName: 'claim',
        args: [
          [
            {
              request: sent[i].request,
              outbox: await t.outboxWitness(sent[i].receipt.txHash, sent[i].id),
              receipt: { receiptsRoot: root, gasUsed: gasUsed[i], leafIndex: BigInt(i), path: paths[i] },
            },
          ],
        ],
      }) as const;

    await t.sendL1(await t.l1.writeContract(await claim(0)));
    await t.warpL1To(sent[1].request.deadline + CLAIM_WINDOW + 1n);
    await expect(t.l1.simulateContract(await refund(sent[0]))).rejects.toThrow(/Outbox__AlreadyNullified/);

    await t.sendL1(await t.l1.writeContract(await refund(sent[1])));
    await expect(t.l1.simulateContract(await claim(1))).rejects.toThrow(/Outbox__AlreadyNullified/);
  });

  it('repeated salt', async () => {
    const params = await sweepParams();
    await t.requestRelay(params);
    await expect(t.requestRelay(params)).rejects.toThrow(/nullifier/i);
  });

  it('insufficient balance', async () => {
    const balance = await t.ledgerBalance();
    const params = await sweepParams({ tip: balance });
    await expect(t.requestRelay(params)).rejects.toThrow(/reverted/);

    // The tx is mined with its public part reverted, which drops the request message of its private part.
    const { receipt } = await t
      .requestRelayCall({ ...params, salt: randomField() })
      .send({ from: t.app, wait: { dontThrowOnRevert: true } });
    expect(receipt.hasExecutionReverted()).toBe(true);
    const effect = await t.context.aztecNode.getTxEffect(receipt.txHash);
    expect(effect!.data.l2ToL1Msgs).toEqual([]);
    expect(await t.ledgerBalance()).toEqual(balance);
  });

  // Last: the warp can prune the unproven chain.
  it('unproven past the claim window', async () => {
    const statePath = t.newStatePath();
    relayer = t.startRelayer({ statePath });
    const sent = await t.requestRelay(await sweepParams());
    await retryUntil(() => isSwept(sent.params), 'request executed', 60, 0.5);
    // The relayer can also run an unproven request of an earlier test.
    expect(loadExecuted(statePath).map(({ request }) => computeRequestId(request))).toContain(sent.id);

    // The warp's L1 block comes with an empty checkpoint, which fails on an unproven chain, so the test mines it.
    await t.warpL1To(sent.request.deadline + CLAIM_WINDOW + 1n);
    await t.mineL1Block();
    await retryUntil(() => Promise.resolve(loadExecuted(statePath).length === 0), 'record deleted', 60, 0.5);
  });
});
