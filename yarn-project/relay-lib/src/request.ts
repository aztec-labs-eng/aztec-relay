import { sha256ToField as sha256ToFr } from '@aztec-labs/foundation/crypto/sha256';

import { type Address, type Hex, encodeAbiParameters, hexToBytes } from 'viem';

export interface RelayRequest {
  app: Hex;
  target: Address;
  calldataHash: Hex;
  gas: bigint;
  maxAztecPerGas: bigint;
  tip: bigint;
  deadline: bigint;
  salt: Hex;
}

const ETH_PER_FEE_ASSET_PRECISION = 10n ** 12n;

export function sha256ToField(data: Hex): Hex {
  return sha256ToFr([Buffer.from(hexToBytes(data))]).toString();
}

export function computeCalldataHash(calldata: Hex): Hex {
  return sha256ToField(calldata);
}

export function computeRequestId(request: RelayRequest): Hex {
  return sha256ToField(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'uint64' },
        { type: 'uint128' },
        { type: 'uint128' },
        { type: 'uint64' },
        { type: 'bytes32' },
      ],
      [
        request.app,
        request.target,
        request.calldataHash,
        request.gas,
        request.maxAztecPerGas,
        request.tip,
        request.deadline,
        request.salt,
      ],
    ),
  );
}

export function computeCreditContent(app: Hex, amount: bigint): Hex {
  return sha256ToField(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [app, amount]));
}

export function maxGasPayment(request: RelayRequest): bigint {
  return request.gas * request.maxAztecPerGas;
}

export function maxCost(request: RelayRequest): bigint {
  return maxGasPayment(request) + request.tip;
}

export function gasPayment(request: RelayRequest, gasUsed: bigint, baseFee: bigint, ethPerFeeAsset: bigint): bigint {
  const used = gasUsed < request.gas ? gasUsed : request.gas;
  const cost = (used * baseFee * ETH_PER_FEE_ASSET_PRECISION + ethPerFeeAsset - 1n) / ethPerFeeAsset;
  const cap = used * request.maxAztecPerGas;
  return cost < cap ? cost : cap;
}

export function feeAssetToEth(amount: bigint, ethPerFeeAsset: bigint): bigint {
  return (amount * ethPerFeeAsset) / ETH_PER_FEE_ASSET_PRECISION;
}
