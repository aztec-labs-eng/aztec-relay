import { sha256ToField as sha256ToFr } from '@aztec-labs/foundation/crypto/sha256';

import { type Address, type Hex, bytesToHex, encodeAbiParameters, hexToBytes, hexToNumber, slice } from 'viem';

import type { OutboxWitness } from './outbox.js';

export interface RelayRequest {
  app: Hex;
  target: Address;
  selector: number;
  argsHash: Hex;
  argsLen: number;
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
const OVERHEAD_GAS = 74_000n;
const CALL_ACCESS_GAS = 5_300n;
const PRECONDITION_OVERHEAD_GAS = 12_700n;
const OVERHEAD_GAS_PER_ARGS_BYTE = 17n;
const FLOOR_GAS_PER_ARGS_BYTE = 40n;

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
        { type: 'uint32' },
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
        request.argsLen,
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

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

export function paidGas(request: RelayRequest, callGas: bigint): bigint {
  const argsLen = BigInt(request.argsLen);
  const call = min(callGas, request.gasLimit + CALL_ACCESS_GAS);
  return (
    OVERHEAD_GAS +
    (request.hasPrecondition ? PRECONDITION_OVERHEAD_GAS : 0n) +
    max(call + argsLen * OVERHEAD_GAS_PER_ARGS_BYTE, argsLen * FLOOR_GAS_PER_ARGS_BYTE)
  );
}

export function maxGasPayment(request: RelayRequest): bigint {
  return paidGas(request, request.gasLimit + CALL_ACCESS_GAS) * request.maxAztecPerGas;
}

export function maxCost(request: RelayRequest): bigint {
  return maxGasPayment(request) + request.relayTip + request.latencyTip;
}

export function gasPayment(
  request: RelayRequest,
  callGas: bigint,
  gasPrice: bigint,
  baseFee: bigint,
  ethPerFeeAsset: bigint,
): bigint {
  const gas = paidGas(request, callGas);
  // What the relayer's transaction pays for the gas: the base fee plus its priority fee.
  const cost = ethToFeeAsset(gas * gasPrice, ethPerFeeAsset);
  // The most the app pays at this base fee: the base fee plus its max priority fee.
  const priorityCap = ethToFeeAsset(gas * baseFee, ethPerFeeAsset) + gas * request.maxPriorityAztecPerGas;
  // The most the app pays at any base fee.
  const cap = gas * request.maxAztecPerGas;
  // The app pays the relayer's cost, up to its two caps.
  return min(min(cost, priorityCap), cap);
}

export function feeAssetToEth(amount: bigint, ethPerFeeAsset: bigint): bigint {
  return (amount * ethPerFeeAsset) / ETH_PER_FEE_ASSET_PRECISION;
}

export function ethToFeeAsset(amount: bigint, ethPerFeeAsset: bigint): bigint {
  return (amount * ETH_PER_FEE_ASSET_PRECISION + ethPerFeeAsset - 1n) / ethPerFeeAsset;
}
