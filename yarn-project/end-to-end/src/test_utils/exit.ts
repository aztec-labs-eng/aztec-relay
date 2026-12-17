import { TestERC20Abi, TestERC20Bytecode, TokenPortalAbi } from '@aztec-foundation/l1-artifacts';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { mintTokensToPrivate } from '@aztec-labs/end-to-end/fixtures/token_utils.js';
import { deployAndInitializeTokenAndBridgeContracts } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';

import { type RelayRequestParams, splitCalldata } from '@aztec-relay/relay-lib';

import { encodeFunctionData, slice, toFunctionSelector } from 'viem';

import { RELAY_TIP, type RelaySetup } from './relay_setup.js';

export const EXIT_AMOUNT = 1000n;
const EXIT_GAS_LIMIT = 300_000n;

// Deploys a token with its bridge and portal, and prepares an exit of `EXIT_AMOUNT` with the request for its relay.
export async function prepareExit(t: RelaySetup) {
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

  // The request carries the selector and arguments of `withdraw` before the Outbox witness, and names the exit's
  // message as its precondition message.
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
    ...splitCalldata(slice(withdraw, 0, 4 + 3 * 32)),
    preconditionMessage: exitLeaf.toString(),
    gasLimit: EXIT_GAS_LIMIT,
    maxAztecPerGas: 2n * (await t.aztecPerGas()),
    relayTip: RELAY_TIP,
    deadline: (await t.l1Time()) + 600n,
    latencyTip: 0n,
    latencyDeadline: 0n,
    salt: Fr.random().toString(),
  };
  const exit = bridge.methods.exit_to_l1_private(token.address, recipient, EXIT_AMOUNT, EthAddress.ZERO, nonce);
  return { exit, authwit, params, recipient, recipientBalance };
}
