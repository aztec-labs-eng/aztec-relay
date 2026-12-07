import { sha256ToField as sha256ToFr } from '@aztec-labs/foundation/crypto/sha256';

import { type Address, type Hex, encodeAbiParameters, hexToBytes, hexToNumber, slice } from 'viem';

export interface RelayRequest {
  app: Hex;
  target: Address;
  selector: number;
  calldataHash: Hex;
  gasLimit: bigint;
  maxAztecPerGas: bigint;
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

export function computeCalldataHash(calldata: Hex): Hex {
  return sha256ToField(calldata);
}

export function computeSelector(calldata: Hex): number {
  return hexToNumber(slice(calldata, 0, 4, { strict: true }));
}

export function computeRequestId(request: RelayRequest): Hex {
  return sha256ToField(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'uint32' },
        { type: 'bytes32' },
        { type: 'uint64' },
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
        request.calldataHash,
        request.gasLimit,
        request.maxAztecPerGas,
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

export function gasPayment(request: RelayRequest, gasUsed: bigint, baseFee: bigint, ethPerFeeAsset: bigint): bigint {
  const used = gasUsed < request.gasLimit ? gasUsed : request.gasLimit;
  const cost = (used * baseFee * ETH_PER_FEE_ASSET_PRECISION + ethPerFeeAsset - 1n) / ethPerFeeAsset;
  const cap = used * request.maxAztecPerGas;
  return cost < cap ? cost : cap;
}

export function feeAssetToEth(amount: bigint, ethPerFeeAsset: bigint): bigint {
  return (amount * ethPerFeeAsset) / ETH_PER_FEE_ASSET_PRECISION;
}
