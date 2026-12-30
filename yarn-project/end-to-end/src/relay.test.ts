import { OutboxAbi } from '@aztec-foundation/l1-artifacts';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';

import { MockSweeperAbi, RelayExecutorAbi, RelayVaultAbi } from '@aztec-relay/l1-contracts';
import {
  RELAY_ARGS_SIZES,
  type RelayRequestParams,
  computeRequestId,
  feeAssetToEth,
  gasPayment,
  lastDeadline,
  maxCost,
  maxGasPayment,
  requestMessageLeaf,
  splitCalldata,
  toRelayCall,
  toRelayRequest,
} from '@aztec-relay/relay-lib';
import { FlashbotsSubmitter, OfacList, PredicateClient, type Relayer, Screener, loadState } from '@aztec-relay/relayer';

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import {
  type Address,
  type Hex,
  concat,
  custom,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseEventLogs,
  parseGwei,
  parseTransaction,
  slice,
  toHex,
} from 'viem';

import { EXIT_AMOUNT, prepareExit } from './test_utils/exit.js';
import {
  CLAIM_WINDOW,
  L1_POLLING_INTERVAL_MS,
  RELAY_TIP,
  RelaySetup,
  type SentRequest,
} from './test_utils/relay_setup.js';

const DEPOSIT = 400n * 10n ** 18n;
const LATENCY_TIP = 100n * 10n ** 18n;
const SWEEP_GAS_LIMIT = 100_000n;
const ABOVE_CLAIM_BASE_FEE = parseGwei('1');

describe('relay', () => {
  let t: RelaySetup;
  let relayer: Relayer | undefined;
  let predicateServer: Server | undefined;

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
    predicateServer?.close();
    predicateServer = undefined;
  });

  const randomField = () => Fr.random().toString();

  const sweepParams = async (overrides: Partial<RelayRequestParams> = {}): Promise<RelayRequestParams> => ({
    target: t.sweeper,
    ...splitCalldata(
      encodeFunctionData({ abi: MockSweeperAbi, functionName: 'sweep', args: [toHex(randomBytes(32))] }),
    ),
    gasLimit: SWEEP_GAS_LIMIT,
    ...(await t.maxAztecFeesPerGas()),
    relayTip: RELAY_TIP,
    deadline: (await t.l1Time()) + 600n,
    latencyTip: 0n,
    latencyDeadline: 0n,
    salt: randomField(),
    ...overrides,
  });

  const mockProverNode = () => {
    const started: number[] = [];
    const node = {
      startProof: (epoch: number) => {
        started.push(epoch);
        return Promise.resolve('job');
      },
      getJobs: () => Promise.resolve([]),
    };
    return { node, started };
  };

  const mockPredicate = async () => {
    const policy = { screened: new Set<string>(), declined: new Set<string>(), down: false };
    predicateServer = createServer((request, response) => {
      void json(request).then(body => {
        const { from } = body as { from: string };
        policy.screened.add(from);
        response.statusCode = policy.down ? 503 : 200;
        response.end(`{"is_compliant":${!policy.declined.has(from)}}`);
      });
    });
    await once(predicateServer.listen(0, '127.0.0.1'), 'listening');
    const { port } = predicateServer.address() as AddressInfo;
    const client = new PredicateClient({
      apiKey: 'key',
      verificationHash: 'policy',
      chain: 'sepolia',
      url: `http://127.0.0.1:${port}`,
    });
    return { client, policy };
  };

  const isSwept = (params: RelayRequestParams) =>
    t.l1.readContract({
      address: t.sweeper,
      abi: MockSweeperAbi,
      functionName: 'swept',
      args: [slice(params.args, 0, 32)],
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

  const claim = async ({ request, receipt, id }: SentRequest) =>
    ({
      address: t.vault,
      abi: [...RelayVaultAbi, ...OutboxAbi],
      functionName: 'claim',
      args: [[{ request, outbox: await t.outboxWitness(receipt.txHash, id) }]],
    }) as const;

  const execute = ({ request, params }: SentRequest) =>
    ({
      address: t.executor,
      abi: RelayExecutorAbi,
      functionName: 'execute',
      args: [toRelayCall(request, params.args)],
    }) as const;

  const warpNearRefund = ({ request }: Pick<SentRequest, 'request'>) =>
    t.warpL1To(lastDeadline(request) + CLAIM_WINDOW - 1800n);

  const refund = async (sent: SentRequest) =>
    ({
      address: t.vault,
      abi: [...RelayVaultAbi, ...OutboxAbi],
      functionName: 'refund',
      args: [[{ request: sent.request, outbox: await t.outboxWitness(sent.receipt.txHash, sent.id) }]],
    }) as const;

  const refunded = (entries: SentRequest[]) =>
    t.l1.getContractEvents({
      address: t.vault,
      abi: RelayVaultAbi,
      eventName: 'Refunded',
      args: { requestId: entries.map(({ id }) => id) },
      fromBlock: 0n,
    });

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
    await warpNearRefund(sent);
    await retryUntil(async () => (await t.aztecBalance(t.relayerAddress)) > relayerBalance, 'claimed', 60, 0.5);

    const [executed] = await t.l1.getContractEvents({
      address: t.executor,
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: sent.id },
      fromBlock: 0n,
    });
    const { baseFeePerGas } = await t.l1.getBlock({ blockNumber: executed.blockNumber });
    const { effectiveGasPrice } = await t.l1.getTransactionReceipt({ hash: executed.transactionHash });
    const gasCost = gasPayment(
      sent.request,
      executed.args.callGas!,
      effectiveGasPrice,
      baseFeePerGas!,
      await t.ethPerFeeAsset(executed.blockNumber),
    );
    expect(gasCost).toBeGreaterThan(0n);
    expect(gasCost).toBeLessThan(maxGasPayment(sent.request));
    expect(await t.aztecBalance(t.relayerAddress)).toEqual(relayerBalance + gasCost + sent.request.relayTip);
    expect(await t.remainder()).toEqual(remainder + maxGasPayment(sent.request) - gasCost);
  });

  it('claims when L1 gas is cheap, or only the closing request an hour before its refund opens', async () => {
    const { baseFeePerGas } = await t.l1.getBlock();
    const depositFor = (params: RelayRequestParams[]) =>
      t.deposit(params.reduce((sum, p) => sum + maxCost(toRelayRequest(t.app, p)), 0n));
    const runAndHold = async (params: RelayRequestParams[]) => {
      const sent: SentRequest[] = [];
      for (const p of params) {
        sent.push(await t.requestRelay(p));
      }
      await retryUntil(async () => (await Promise.all(params.map(isSwept))).every(Boolean), 'executed', 120, 0.5);
      await t.setNextL1BaseFee(ABOVE_CLAIM_BASE_FEE);
      await t.prove(sent.at(-1)!.receipt);
      await sleep(3000);
      expect((await Promise.all(sent.map(isClaimed))).some(Boolean)).toBe(false);
      return sent;
    };
    relayer = t.startRelayer();
    try {
      const cheapParams: RelayRequestParams[] = [];
      for (let i = 0; i < 2; i++) {
        cheapParams.push(await sweepParams({ deadline: (await t.l1Time()) + 3600n }));
      }
      await depositFor(cheapParams);
      const held = await runAndHold(cheapParams);
      await t.setNextL1BaseFee(1n);
      await retryUntil(async () => (await Promise.all(held.map(isClaimed))).every(Boolean), 'claimed', 60, 0.5);
      const batch = await t.l1.getContractEvents({
        address: t.vault,
        abi: RelayVaultAbi,
        eventName: 'Claimed',
        args: { requestId: held.map(({ id }) => id), relayer: t.relayerAddress },
        fromBlock: 0n,
      });
      expect(batch.map(({ transactionHash }) => transactionHash)).toEqual(Array(2).fill(batch[0].transactionHash));

      await t.setNextL1BaseFee(baseFeePerGas!);
      const time = await t.l1Time();
      const closingParams = [
        await sweepParams({ deadline: time + 3600n }),
        await sweepParams({ deadline: time + 3n * 3600n }),
      ];
      await depositFor(closingParams);
      const [closing, later] = await runAndHold(closingParams);
      await warpNearRefund(closing);
      await retryUntil(() => isClaimed(closing), 'claimed before its refund opens', 60, 0.5);
      expect(await isClaimed(later)).toBe(false);
    } finally {
      await t.setNextL1BaseFee(baseFeePerGas!);
    }
  });

  it('every size', async () => {
    relayer = t.startRelayer();

    // Each request fills one size of arguments: those of a `sweep` and random bytes after them, which the sweeper
    // ignores.
    const requests: RelayRequestParams[] = [];
    for (const size of RELAY_ARGS_SIZES) {
      const params = await sweepParams({ deadline: (await t.l1Time()) + 3600n });
      requests.push({ ...params, args: concat([params.args, toHex(randomBytes(size * 31 - 32))]) });
    }
    await t.deposit(requests.reduce((sum, params) => sum + maxCost(toRelayRequest(t.app, params)), 0n));

    const sent: SentRequest[] = [];
    for (const params of requests) {
      sent.push(await t.requestRelay(params));
    }
    await retryUntil(async () => (await Promise.all(requests.map(isSwept))).every(Boolean), 'executed', 120, 0.5);

    const executed = await t.l1.getContractEvents({
      address: t.executor,
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: sent.map(({ id }) => id) },
      fromBlock: 0n,
    });
    const measuredGas = executed.map(({ args }) => args.callGas!).sort((a, b) => (a < b ? -1 : 1));
    expect(measuredGas).toHaveLength(sent.length);
    expect(measuredGas.at(-1)! - measuredGas[0]).toBeLessThan(1_000n);
    for (const { request } of sent) {
      await t.expectPaidGasToCoverTransaction(request);
    }

    // The executor runs only the arguments of the request's hash, and a claim pays only for the request's id, so the
    // ledger and L1 hashed the same bytes.
    await t.prove(sent.at(-1)!.receipt);
    await warpNearRefund(sent[0]);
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
      expect(args.payment!).toBeGreaterThan(request.relayTip);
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
    await warpNearRefund(sent);
    await retryUntil(async () => (await t.aztecBalance(t.relayerAddress)) > relayerBalance, 'claimed', 60, 0.5);
  });

  it('a request whose transaction died goes out last', async () => {
    const dying = await t.requestRelay(await sweepParams());
    const other = await t.requestRelay(await sweepParams());
    let deadNonce: number | undefined;
    let dyingSends = 0;
    let droppedBehindDead = 0;
    const endpoint = custom({
      request: async ({ method, params }: { method: string; params: [Hex] }) => {
        const nonce = parseTransaction(params[0]).nonce!;
        if (params[0].includes(dying.params.args.slice(2))) {
          dyingSends++;
          deadNonce = nonce;
        } else if (deadNonce !== undefined && nonce > deadNonce) {
          droppedBehindDead++;
        } else {
          deadNonce = undefined;
          return await t.l1.transport.request({ method, params });
        }
        return keccak256(params[0]);
      },
    });
    relayer = t.startRelayer({
      submitter: new FlashbotsSubmitter(t.relayerL1, t.relayerAccount, 10, endpoint, L1_POLLING_INTERVAL_MS),
    });
    await retryUntil(() => Promise.resolve(droppedBehindDead === 1), 'both transactions sent', 60, 0.5);

    await t.prove(other.receipt);
    await retryUntil(
      async () => {
        await t.mineL1Block();
        return await isSwept(other.params);
      },
      'other request executed',
      60,
      0.5,
    );
    await retryUntil(() => Promise.resolve(dyingSends >= 2), 'dying request sent again', 60, 0.5);
    expect(droppedBehindDead).toEqual(1);
  });

  it('restart', async () => {
    const statePath = t.newStatePath();
    relayer = t.startRelayer({ statePath });
    const sent = await t.requestRelay(await sweepParams());
    await retryUntil(() => isSwept(sent.params), 'request executed', 60, 0.5);
    await relayer.stop();

    // The request is now in a finalized block, so the scan cannot find it, and the claim can only come from the file.
    await t.prove(sent.receipt);
    await t.finalize();
    await warpNearRefund(sent);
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

  it('claims its own run after losing its state file', async () => {
    const { baseFeePerGas } = await t.l1.getBlock();
    relayer = t.startRelayer();
    const sent = await t.requestRelay(await sweepParams());
    await retryUntil(() => isSwept(sent.params), 'request executed', 60, 0.5);
    await relayer.stop();
    await t.prove(sent.receipt);
    expect(await t.context.aztecNode.getBlockNumber('finalized')).toBeLessThan(sent.receipt.blockNumber!);

    const statePath = t.newStatePath();
    relayer = t.startRelayer({ statePath });
    const isStored = () => loadState(statePath).some(({ request }) => computeRequestId(request) === sent.id);
    await retryUntil(() => Promise.resolve(isStored()), 'request found again', 60, 0.5);
    try {
      await t.warpL1To(lastDeadline(sent.request) + 1n);
      await t.setNextL1BaseFee(1n);
      await retryUntil(() => isClaimed(sent), 'claimed', 60, 0.5);
    } finally {
      await t.setNextL1BaseFee(baseFeePerGas!);
    }
  });

  it('stop in flight', async () => {
    // The endpoint holds the `execute` tx, and the relayer stops while it waits for the tx.
    const statePath = t.newStatePath();
    let held: { raw: Hex; recorded: boolean } | undefined;
    const endpoint = custom({
      request: ({ params: [raw] }: { params: [Hex] }) => {
        const hash = keccak256(raw);
        held = { raw, recorded: loadState(statePath).some(({ l1TxHash }) => l1TxHash === hash) };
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
    await warpNearRefund(sent);
    relayer = t.startRelayer({ statePath });
    await retryUntil(() => isClaimed(sent), 'claimed', 60, 0.5);
  });

  it('does not run a request that another relayer already ran', async () => {
    const first = await t.requestRelay(
      await sweepParams({
        ...splitCalldata(
          encodeFunctionData({ abi: MockSweeperAbi, functionName: 'swept', args: [toHex(randomBytes(32))] }),
        ),
      }),
    );
    await t.sendL1(await t.l1.writeContract(execute(first)));

    relayer = t.startRelayer();
    const later = await t.requestRelay(await sweepParams());
    await retryUntil(() => isSwept(later.params), 'later request executed', 60, 0.5);

    const executed = await t.l1.getContractEvents({
      address: t.executor,
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: first.id },
      fromBlock: 0n,
    });
    expect(executed).toHaveLength(1);
  });

  it('does not run a request that pays less than the gas price', async () => {
    relayer = t.startRelayer();
    const underpriced = [
      await t.requestRelay(await sweepParams({ maxAztecPerGas: 0n })),
      await t.requestRelay(await sweepParams({ maxPriorityAztecPerGas: 0n })),
    ];
    const later = await t.requestRelay(await sweepParams());
    await retryUntil(() => isSwept(later.params), 'later request executed', 60, 0.5);
    expect(await Promise.all(underpriced.map(({ params }) => isSwept(params)))).toEqual([false, false]);
  });

  it('does not run a request whose tip leaves less than the minimum profit', async () => {
    const params = [await sweepParams({ relayTip: RELAY_TIP / 2n }), await sweepParams({ relayTip: 2n * RELAY_TIP })];
    await t.deposit(params.reduce((sum, p) => sum + maxCost(toRelayRequest(t.app, p)), 0n));
    relayer = t.startRelayer({ minRelayProfit: feeAssetToEth(RELAY_TIP, await t.ethPerFeeAsset()) });
    const short = await t.requestRelay(params[0]);
    const paying = await t.requestRelay(params[1]);
    await retryUntil(() => isSwept(paying.params), 'paying request executed', 60, 0.5);
    expect(await isSwept(short.params)).toEqual(false);

    await relayer.stop();
    relayer = t.startRelayer();
    await retryUntil(() => isSwept(short.params), 'short request executed', 60, 0.5);
  });

  it('exit', async () => {
    const { exit, authwit, params, recipientBalance } = await prepareExit(t);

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
    expect(await t.aztecBalance(t.relayerAddress)).toEqual(relayerBalance);
    await t.expectPaidGasToCoverTransaction(toRelayRequest(t.app, params));

    await warpNearRefund({ request: toRelayRequest(t.app, params) });
    await retryUntil(
      async () => (await t.aztecBalance(t.relayerAddress)) > relayerBalance + RELAY_TIP,
      'paid',
      60,
      0.5,
    );
  });

  it('exit in another tx', async () => {
    const { exit, authwit, params, recipientBalance } = await prepareExit(t);

    // The exit goes in one tx. The request goes in the next, and names the exit's tx.
    const { receipt: exitReceipt } = await exit.send({ from: t.app, authWitnesses: [authwit] });
    relayer = t.startRelayer();
    const relayerBalance = await t.aztecBalance(t.relayerAddress);
    const sent = await t.requestRelay({ ...params, preconditionMessageTx: exitReceipt.txHash });

    await sleep(3000);
    expect(await recipientBalance()).toEqual(0n);

    await t.prove(sent.receipt);
    await retryUntil(async () => (await recipientBalance()) === EXIT_AMOUNT, 'exit executed', 60, 0.5);
    await warpNearRefund(sent);
    await retryUntil(
      async () => (await t.aztecBalance(t.relayerAddress)) > relayerBalance + RELAY_TIP,
      'paid',
      60,
      0.5,
    );
  });

  it('drops a request that pays a sanctioned address', async () => {
    const [listed, declined, other] = [1, 2, 3].map(() => EthAddress.random().toString());
    const sdnList = `<sdnList><sdnEntry><idList><id>
      <idType>Digital Currency Address - ETH</idType>
      <idNumber>${listed}</idNumber>
    </id></idList></sdnEntry></sdnList>`;
    const { client, policy } = await mockPredicate();
    policy.declined.add(declined);
    const ofac = await OfacList.start(`data:text/xml,${encodeURIComponent(sdnList)}`);
    relayer = t.startRelayer({
      screener: await Screener.create(t.relayerL1, t.relayerAddress, { ofac, predicate: client }),
    });

    await t.sendL1(
      await t.l1.writeContract({ address: t.aztec, abi: erc20Abi, functionName: 'transfer', args: [t.executor, 3n] }),
    );
    const pay = async (recipient: Address) =>
      await t.requestRelay(
        await sweepParams({
          target: t.aztec,
          ...splitCalldata(encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, 1n] })),
        }),
      );
    await pay(listed);
    await pay(declined);
    await pay(other);

    await retryUntil(async () => (await t.aztecBalance(other)) === 1n, 'other request executed', 60, 0.5);
    expect(await t.aztecBalance(listed)).toEqual(0n);
    expect(await t.aztecBalance(declined)).toEqual(0n);
    expect([listed, declined, other].map(address => policy.screened.has(address))).toEqual([false, true, true]);
  });

  it('holds an exit until Predicate answers', async () => {
    const { exit, authwit, params, recipient, recipientBalance } = await prepareExit(t);
    const { client, policy } = await mockPredicate();
    policy.down = true;
    relayer = t.startRelayer({
      screener: await Screener.create(t.relayerL1, t.relayerAddress, { predicate: client }),
    });
    const { receipt } = await new BatchCall(t.context.wallet, [exit, t.requestRelayCall(params)]).send({
      from: t.app,
      authWitnesses: [authwit],
    });
    await t.prove(receipt);
    await retryUntil(() => Promise.resolve(policy.screened.has(recipient.toString())), 'exit screened', 60, 0.5);
    await sleep(3000);
    expect(await recipientBalance()).toEqual(0n);

    policy.down = false;
    await retryUntil(async () => (await recipientBalance()) === EXIT_AMOUNT, 'exit executed', 60, 0.5);
  });

  it('runs a request as soon as its precondition is proven, without waiting out its backoff', async () => {
    const params = await sweepParams();
    const id = computeRequestId({ ...toRelayRequest(t.app, params), hasPrecondition: true });
    const sent = await t.requestRelay({ ...params, preconditionMessage: requestMessageLeaf(id, t.domain).toString() });
    expect(sent.id).toEqual(id);

    const started = Date.now();
    relayer = t.startRelayer();
    await sleep(20_000);

    await t.prove(sent.receipt);
    const backoffEnd = new Date(started + 1_000 + 2_000 + 4_000 + 8_000 + 16_000);
    await retryUntil(() => isSwept(sent.params), 'request executed', { deadline: backoffEnd }, 0.5);
  });

  it('latency tip', async () => {
    const balance = await t.ledgerBalance();

    const prover = t.relayerAddress;
    const sent = await t.requestRelay(
      await sweepParams({ latencyTip: LATENCY_TIP, latencyDeadline: (await t.l1Time()) + 300n }),
    );
    expect(await t.ledgerBalance()).toEqual(balance - maxCost(sent.request));
    await t.proveAs(prover);
    await t.timestampProvenTip();

    await t.sendL1(await t.l1.writeContract(execute(sent)));
    const proverBalance = await t.aztecBalance(prover);
    const remainder = await t.remainder();
    const { logs } = await t.sendL1(await t.l1.writeContract(await claim(sent)));
    const [claimed] = parseEventLogs({ abi: RelayVaultAbi, eventName: 'Claimed', logs });
    const [paid] = parseEventLogs({ abi: RelayVaultAbi, eventName: 'LatencyTipPaid', logs });
    expect(paid.args).toEqual({ requestId: sent.id, prover, amount: LATENCY_TIP });
    expect(await t.aztecBalance(prover)).toEqual(proverBalance + LATENCY_TIP);
    expect(await t.remainder()).toEqual(remainder + maxGasPayment(sent.request) + RELAY_TIP - claimed.args.payment);
  });

  it('latency tip refund', async () => {
    const prover = t.relayerAddress;
    const sent = await t.requestRelay(
      await sweepParams({ latencyTip: LATENCY_TIP, latencyDeadline: (await t.l1Time()) + 300n }),
    );
    await t.proveAs(prover);
    await t.timestampProvenTip();
    await expect(t.l1.simulateContract(await refund(sent))).rejects.toThrow(/RefundTooEarly/);

    const proverBalance = await t.aztecBalance(prover);
    const remainder = await t.remainder();
    await t.warpL1To(sent.request.deadline + 1n);
    await t.sendL1(await t.l1.writeContract(await refund(sent)));
    expect(await t.aztecBalance(prover)).toEqual(proverBalance + LATENCY_TIP);
    expect(await t.remainder()).toEqual(remainder + maxGasPayment(sent.request));
    await expect(t.l1.simulateContract(await refund(sent))).rejects.toThrow(/Outbox__AlreadyNullified/);
  });

  it('latency tip proven late', async () => {
    const sent = await t.requestRelay(
      await sweepParams({ latencyTip: LATENCY_TIP, latencyDeadline: await t.l1Time() }),
    );
    await t.proveAs(t.relayerAddress);
    await t.timestampProvenTip();

    const remainder = await t.remainder();
    await t.warpL1To(sent.request.deadline + 1n);
    await t.sendL1(await t.l1.writeContract(await refund(sent)));
    expect(await t.remainder()).toEqual(remainder + maxGasPayment(sent.request) + LATENCY_TIP);
  });

  it('unprofitable latency tip', async () => {
    const amount = await t.proofLatencyTip();
    await t.deposit(amount);
    await t.proveAs(t.l1.account.address);
    const { node, started } = mockProverNode();
    const statePath = t.newStatePath();
    relayer = t.startRelayer({ statePath, prover: { node, provingCostPerCheckpoint: amount, provingSeconds: 60n } });
    const sent = await t.requestRelay(
      await sweepParams({ latencyTip: amount, latencyDeadline: (await t.l1Time()) + 600n }),
    );

    await retryUntil(() => isSwept(sent.params), 'request executed', 60, 0.5);
    await sleep(3000);
    expect(started).toEqual([]);

    await relayer.stop();
    relayer = t.startRelayer({ statePath, prover: { node, provingCostPerCheckpoint: 0n, provingSeconds: 60n } });
    await retryUntil(() => Promise.resolve(started.length > 0), 'proof started', 60, 0.5);
    expect(started).toHaveLength(1);
  });

  it('refunds a request that cannot run to collect its latency tip', async () => {
    const { baseFeePerGas } = await t.l1.getBlock();
    const amount = await t.proofLatencyTip();
    await t.deposit(amount);
    await t.proveAs(t.l1.account.address);
    const { node, started } = mockProverNode();
    relayer = t.startRelayer({ prover: { node, provingCostPerCheckpoint: 0n, provingSeconds: 60n } });
    const params = await sweepParams({
      relayTip: 0n,
      latencyTip: amount,
      latencyDeadline: (await t.l1Time()) + 600n,
    });
    await t.sendL1(
      await t.l1.writeContract({
        address: t.sweeper,
        abi: MockSweeperAbi,
        functionName: 'sweep',
        args: [slice(params.args, 0, 32)],
      }),
    );
    const sent = await t.requestRelay(params);
    await retryUntil(() => Promise.resolve(started.length > 0), 'proof started', 60, 0.5);
    await t.proveAs(t.relayerAddress);
    await t.timestampProvenTip();

    const remainder = await t.remainder();
    await t.warpL1To(lastDeadline(sent.request) + 1n);
    const tipPaid = async () => {
      const [paid] = await t.l1.getContractEvents({
        address: t.vault,
        abi: RelayVaultAbi,
        eventName: 'LatencyTipPaid',
        args: { requestId: sent.id, prover: t.relayerAddress },
        fromBlock: 0n,
      });
      return paid;
    };
    try {
      await t.setNextL1BaseFee(1n);
      const { args } = await retryUntil(tipPaid, 'latency tip refunded', 60, 0.5);
      expect(args.amount).toEqual(amount);
      expect(await t.remainder()).toEqual(remainder + maxGasPayment(sent.request));
    } finally {
      await t.setNextL1BaseFee(baseFeePerGas!);
    }
  });

  it('refunds unclaimed requests in one batch when L1 gas is cheap', async () => {
    const { baseFeePerGas } = await t.l1.getBlock();
    await t.proveAs(t.l1.account.address);
    await t.finalize();
    const statePath = t.newStatePath();
    relayer = t.startRelayer({ statePath });
    const params: RelayRequestParams[] = [];
    for (let i = 0; i < 4; i++) {
      params.push(await sweepParams({ maxPriorityAztecPerGas: 0n }));
    }
    await t.deposit(params.reduce((sum, p) => sum + maxCost(toRelayRequest(t.app, p)), 0n));
    const sent: SentRequest[] = [];
    for (const p of params) {
      sent.push(await t.requestRelay(p));
    }
    const [ran, refundedByHand, ...neverRan] = sent;
    await t.sendL1(await t.l1.writeContract(execute(ran)));
    await retryUntil(() => Promise.resolve(loadState(statePath).length === sent.length), 'requests stored', 60, 0.5);
    await relayer.stop();

    try {
      await t.prove(sent.at(-1)!.receipt);
      await t.warpL1To(lastDeadline(sent.at(-1)!.request) + 1n);
      await t.sendL1(await t.l1.writeContract(await refund(refundedByHand)));
      await t.setNextL1BaseFee(ABOVE_CLAIM_BASE_FEE);
      const relayerBalance = await t.aztecBalance(t.relayerAddress);
      const remainder = await t.remainder();
      relayer = t.startRelayer({ statePath });
      await sleep(3000);
      expect(await refunded(neverRan)).toEqual([]);

      await t.setNextL1BaseFee(1n);
      await retryUntil(async () => (await refunded(neverRan)).length === neverRan.length, 'refunded', 60, 0.5);
      const batch = await refunded(neverRan);
      expect(batch.map(({ transactionHash }) => transactionHash)).toEqual(Array(2).fill(batch[0].transactionHash));
      expect(batch.map(({ args }) => args)).toEqual(
        neverRan.map(({ id, request }) => ({
          requestId: id,
          refunder: t.relayerAddress,
          payment: RELAY_TIP,
          remainder: maxGasPayment(request),
        })),
      );
      expect(await t.aztecBalance(t.relayerAddress)).toEqual(relayerBalance + 2n * RELAY_TIP);
      expect(await t.remainder()).toEqual(
        remainder + neverRan.reduce((sum, { request }) => sum + maxGasPayment(request), 0n),
      );
      expect(await refunded([ran])).toEqual([]);

      await t.proveAs(t.l1.account.address);
      await t.warpL1To(lastDeadline(ran.request) + CLAIM_WINDOW + 1n);
      await t.setNextL1BaseFee(1n);
      await retryUntil(async () => (await refunded([ran])).length === 1, 'refunded after the claim window', 60, 0.5);
      expect(await t.aztecBalance(t.relayerAddress)).toEqual(relayerBalance + 3n * RELAY_TIP);
      await retryUntil(() => Promise.resolve(loadState(statePath).length === 0), 'records deleted', 60, 0.5);
    } finally {
      await t.setNextL1BaseFee(baseFeePerGas!);
    }
  });

  it('does not refund a request whose tip leaves less than the minimum profit', async () => {
    const { baseFeePerGas } = await t.l1.getBlock();
    await t.proveAs(t.l1.account.address);
    const params = [
      await sweepParams({ maxPriorityAztecPerGas: 0n, relayTip: RELAY_TIP / 2n }),
      await sweepParams({ maxPriorityAztecPerGas: 0n, relayTip: 2n * RELAY_TIP }),
    ];
    await t.deposit(params.reduce((sum, p) => sum + maxCost(toRelayRequest(t.app, p)), 0n));
    const statePath = t.newStatePath();
    relayer = t.startRelayer({ statePath, minRelayProfit: feeAssetToEth(RELAY_TIP, await t.ethPerFeeAsset()) });
    const short = await t.requestRelay(params[0]);
    const paying = await t.requestRelay(params[1]);
    await t.prove(paying.receipt);
    try {
      await t.warpL1To(lastDeadline(paying.request) + 1n);
      await t.setNextL1BaseFee(1n);
      await retryUntil(async () => (await refunded([paying])).length === 1, 'paying request refunded', 60, 0.5);
      await sleep(3000);
      expect(await refunded([short])).toEqual([]);

      await relayer.stop();
      relayer = t.startRelayer({ statePath });
      await t.setNextL1BaseFee(1n);
      await retryUntil(async () => (await refunded([short])).length === 1, 'short request refunded', 60, 0.5);
    } finally {
      await t.setNextL1BaseFee(baseFeePerGas!);
    }
  });

  it('refund', async () => {
    const balance = await t.ledgerBalance();
    const remainder = await t.remainder();

    // No relayer runs.
    const sent = await t.requestRelay(await sweepParams());
    expect(await t.ledgerBalance()).toEqual(balance - maxCost(sent.request));
    await t.prove(sent.receipt);

    await expect(t.l1.simulateContract(await refund(sent))).rejects.toThrow(/RefundTooEarly/);
    await t.warpL1To(sent.request.deadline + 1n);
    const refunderBalance = await t.aztecBalance(t.l1.account.address);
    await t.sendL1(await t.l1.writeContract(await refund(sent)));
    expect(await t.aztecBalance(t.l1.account.address)).toEqual(refunderBalance + RELAY_TIP);
    expect(await t.remainder()).toEqual(remainder + maxGasPayment(sent.request));

    const pushed = await t.sendL1(
      await t.l1.writeContract({
        address: t.vault,
        abi: RelayVaultAbi,
        functionName: 'pushRemainder',
        args: [t.app.toString()],
      }),
    );
    await t.credit(pushed);
    expect(await t.remainder()).toEqual(1n);
    expect(await t.ledgerBalance()).toEqual(balance + remainder - RELAY_TIP - 1n);
    expect(await isSwept(sent.params)).toBe(false);
  });

  it('paid or refunded', async () => {
    // The test is the relayer here: it runs two requests, and claims only the first.
    const sent = [await t.requestRelay(await sweepParams()), await t.requestRelay(await sweepParams())];
    for (const entry of sent) {
      await t.sendL1(await t.l1.writeContract(execute(entry)));
    }
    await t.prove(sent[1].receipt);

    await expect(t.l1.simulateContract({ ...(await claim(sent[0])), account: t.relayerAddress })).rejects.toThrow(
      /ReceiptNotFound/,
    );
    await t.sendL1(await t.l1.writeContract(await claim(sent[0])));
    await t.warpL1To(sent[1].request.deadline + CLAIM_WINDOW + 1n);
    await expect(t.l1.simulateContract(await refund(sent[0]))).rejects.toThrow(/Outbox__AlreadyNullified/);

    await t.sendL1(await t.l1.writeContract(await refund(sent[1])));
    await expect(t.l1.simulateContract(await claim(sent[1]))).rejects.toThrow(/Outbox__AlreadyNullified/);
  });

  it('repeated salt', async () => {
    const params = await sweepParams();
    await t.requestRelay(params);
    await expect(t.requestRelay(params)).rejects.toThrow(/nullifier/i);
  });

  it('insufficient balance', async () => {
    const balance = await t.ledgerBalance();
    const params = await sweepParams({ relayTip: balance });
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
  it('drops a request a week after its last deadline', async () => {
    const statePath = t.newStatePath();
    relayer = t.startRelayer({ statePath });
    const sent = await t.requestRelay(await sweepParams());
    const isStored = () => loadState(statePath).some(({ request }) => computeRequestId(request) === sent.id);
    await retryUntil(() => isSwept(sent.params), 'request executed', 60, 0.5);
    expect(isStored()).toBe(true);

    // The warp's L1 block comes with an empty checkpoint, which fails on an unproven chain, so the test mines it.
    await t.warpL1To(sent.request.deadline + CLAIM_WINDOW + 1n);
    await t.mineL1Block();
    await sleep(3000);
    expect(isStored()).toBe(true);

    await t.warpL1To(sent.request.deadline + 7n * 86_400n + 1n);
    await t.mineL1Block();
    await retryUntil(() => Promise.resolve(!isStored()), 'record deleted', 60, 0.5);
  });
});
