import { sha256ToField as sha256ToFr } from '@aztec-labs/foundation/crypto/sha256';

import { type Address, type Hex, bytesToHex, encodeAbiParameters, hexToBytes, hexToNumber, slice } from 'viem';

import type { OutboxWitness } from './outbox.js';

export interface RelayRequest {
  app: Hex;
  target: Address;
  selector: number;
  argsHash: Hex;
  hasPrecondition: boolean;
  gasLimit: bigint;
  maxAztecPerGas: bigint;
  maxPriorityAztecPerGas: bigint;
  relayTip: bigint;
  deadline: bigint;
  latencyTip: bigint;
  latencyDeadline: bigint;
  salt: Hex;
}

const ETH_PER_FEE_ASSET_PRECISION = 10n ** 12n;

function sha256ToField(data: Hex): Hex {
  return sha256ToFr([Buffer.from(hexToBytes(data))]).toString();
}

export function computeArgsHash(args: Hex): Hex {
  return sha256ToField(args);
}

export function splitCalldata(calldata: Hex): { selector: number; args: Hex } {
  const selector = hexToNumber(slice(calldata, 0, 4, { strict: true }));
  return { selector, args: bytesToHex(hexToBytes(calldata).subarray(4)) };
}

export function toRelayCall(request: RelayRequest, args: Hex, preconditionWitness?: OutboxWitness) {
  return {
    request,
    args,
    preconditionWitness: preconditionWitness ?? { epoch: 0n, numCheckpointsInEpoch: 0n, leafIndex: 0n, path: [] },
  };
}

export function computeRequestId(request: RelayRequest): Hex {
  return sha256ToField(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'uint32' },
        { type: 'bytes32' },
        { type: 'bool' },
        { type: 'uint64' },
        { type: 'uint128' },
        { type: 'uint128' },
        { type: 'uint128' },
        { type: 'uint64' },
        { type: 'uint128' },
        { type: 'uint64' },
        { type: 'bytes32' },
      ],
      [
        request.app,
        request.target,
        request.selector,
        request.argsHash,
        request.hasPrecondition,
        request.gasLimit,
        request.maxAztecPerGas,
        request.maxPriorityAztecPerGas,
        request.relayTip,
        request.deadline,
        request.latencyTip,
        request.latencyDeadline,
        request.salt,
      ],
    ),
  );
}

export function computeCreditContent(app: Hex, amount: bigint): Hex {
  return sha256ToField(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [app, amount]));
}

export function lastDeadline(request: RelayRequest): bigint {
  return request.latencyTip > 0n && request.latencyDeadline > request.deadline
    ? request.latencyDeadline
    : request.deadline;
}

export function maxGasPayment(request: RelayRequest): bigint {
  return request.gasLimit * request.maxAztecPerGas;
}

export function maxCost(request: RelayRequest): bigint {
  return maxGasPayment(request) + request.relayTip + request.latencyTip;
}

export function gasPayment(
  request: RelayRequest,
  gasUsed: bigint,
  gasPrice: bigint,
  baseFee: bigint,
  ethPerFeeAsset: bigint,
): bigint {
  const used = gasUsed < request.gasLimit ? gasUsed : request.gasLimit;
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  // What the relayer's transaction pays for the gas: the base fee plus its priority fee.
  const cost = ethToFeeAsset(used * gasPrice, ethPerFeeAsset);
  // The most the app pays at this base fee: the base fee plus its max priority fee.
  const priorityCap = ethToFeeAsset(used * baseFee, ethPerFeeAsset) + used * request.maxPriorityAztecPerGas;
  // The most the app pays at any base fee.
  const cap = used * request.maxAztecPerGas;
  // The app pays the relayer's cost, up to its two caps.
  return min(min(cost, priorityCap), cap);
}

export function feeAssetToEth(amount: bigint, ethPerFeeAsset: bigint): bigint {
  return (amount * ethPerFeeAsset) / ETH_PER_FEE_ASSET_PRECISION;
}

export function ethToFeeAsset(amount: bigint, ethPerFeeAsset: bigint): bigint {
  return (amount * ETH_PER_FEE_ASSET_PRECISION + ethPerFeeAsset - 1n) / ethPerFeeAsset;
}
