import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { Tx } from '@aztec-labs/stdlib/tx';

import { type Address, type Hex, bytesToHex, hexToBytes } from 'viem';

import { RELAY_CALLDATA_FIELDS, packCalldata, unpackCalldata } from './calldata.js';
import { type RelayRequest, computeCalldataHash } from './request.js';

const DEBIT_FIELDS = 2;
const RELAY_PAYLOAD_FIELDS = 8;

export interface RelayRequestParams {
  target: Address;
  calldata: Hex;
  preconditionMessage: Hex;
  gas: bigint;
  maxAztecPerGas: bigint;
  tip: bigint;
  deadline: bigint;
  salt: Hex;
}

export interface DecodedRequest {
  app: AztecAddress;
  params: RelayRequestParams;
}

export function toRelayRequest(app: AztecAddress, params: RelayRequestParams): RelayRequest {
  return {
    app: app.toString(),
    target: params.target,
    calldataHash: computeCalldataHash(params.calldata),
    gas: params.gas,
    maxAztecPerGas: params.maxAztecPerGas,
    tip: params.tip,
    deadline: params.deadline,
    salt: params.salt,
  };
}

export function toRequestRelayArgs(
  params: RelayRequestParams,
): [EthAddress, number, Fr[], Fr, bigint, bigint, bigint, bigint, Fr] {
  const calldata = Buffer.from(hexToBytes(params.calldata));
  return [
    EthAddress.fromString(params.target),
    calldata.length,
    packCalldata(calldata),
    Fr.fromHexString(params.preconditionMessage),
    params.gas,
    params.maxAztecPerGas,
    params.tip,
    params.deadline,
    Fr.fromHexString(params.salt),
  ];
}

// The caller must still check each request against the L2-to-L1 messages of the tx.
export function decodeRelayRequests(tx: Tx, ledger: AztecAddress, debitSelector: FunctionSelector): DecodedRequest[] {
  const length = 1 + DEBIT_FIELDS + RELAY_PAYLOAD_FIELDS + RELAY_CALLDATA_FIELDS;
  const requests: DecodedRequest[] = [];
  for (const { request, calldata: values } of tx.getPublicCallRequestsWithCalldata()) {
    if (
      !request.contractAddress.equals(ledger) ||
      !request.msgSender.equals(ledger) ||
      values.length !== length ||
      !values[0].equals(debitSelector.toField())
    ) {
      continue;
    }
    const [, app, , target, calldataLen, preconditionMessage, gas, maxAztecPerGas, tip, deadline, salt, ...packed] =
      values;
    try {
      requests.push({
        app: AztecAddress.fromFieldUnsafe(app),
        params: {
          target: EthAddress.fromField(target).toString(),
          calldata: bytesToHex(unpackCalldata(packed, Number(calldataLen.toBigInt()))),
          preconditionMessage: preconditionMessage.toString(),
          gas: gas.toBigInt(),
          maxAztecPerGas: maxAztecPerGas.toBigInt(),
          tip: tip.toBigInt(),
          deadline: deadline.toBigInt(),
          salt: salt.toString(),
        },
      });
    } catch {
      continue;
    }
  }
  return requests;
}
