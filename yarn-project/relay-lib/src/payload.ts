import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { Tx } from '@aztec-labs/stdlib/tx';

import { type Address, type Hex, bytesToHex, hexToBytes } from 'viem';

import { RELAY_CALLDATA_FIELDS_512, packCalldata, unpackCalldata } from './calldata.js';
import { type RelayRequest, computeCalldataHash } from './request.js';

export const DEBIT_FIELDS = 2;
export const RELAY_PAYLOAD_FIELDS = 8;

export interface RelayRequestParams {
  target: Address;
  calldata: Hex;
  outboxMessage: Hex;
  gas: bigint;
  maxAztecPerGas: bigint;
  tip: bigint;
  deadline: bigint;
  salt: Hex;
}

export interface RelayPayload {
  request: RelayRequest;
  calldata: Hex;
  outboxMessage: Hex;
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
    Fr.fromHexString(params.outboxMessage),
    params.gas,
    params.maxAztecPerGas,
    params.tip,
    params.deadline,
    Fr.fromHexString(params.salt),
  ];
}

// The relay requests that `ledger` enqueued in the tx. `debitSelector` is the selector of the ledger's `_request_relay`.
// The caller must still check each request against the L2-to-L1 messages of the tx.
export function decodeRelayPayloads(tx: Tx, ledger: AztecAddress, debitSelector: FunctionSelector): RelayPayload[] {
  const length = 1 + DEBIT_FIELDS + RELAY_PAYLOAD_FIELDS + RELAY_CALLDATA_FIELDS_512;
  const payloads: RelayPayload[] = [];
  for (const { request, calldata: values } of tx.getPublicCallRequestsWithCalldata()) {
    if (
      !request.contractAddress.equals(ledger) ||
      !request.msgSender.equals(ledger) ||
      values.length !== length ||
      !values[0].equals(debitSelector.toField())
    ) {
      continue;
    }
    const [, app, , target, calldataLen, outboxMessage, gas, maxAztecPerGas, tip, deadline, salt, ...packed] = values;
    try {
      const calldata = bytesToHex(unpackCalldata(packed, Number(calldataLen.toBigInt())));
      payloads.push({
        request: {
          app: app.toString(),
          target: EthAddress.fromField(target).toString(),
          calldataHash: computeCalldataHash(calldata),
          gas: gas.toBigInt(),
          maxAztecPerGas: maxAztecPerGas.toBigInt(),
          tip: tip.toBigInt(),
          deadline: deadline.toBigInt(),
          salt: salt.toString(),
        },
        calldata,
        outboxMessage: outboxMessage.toString(),
      });
    } catch {
      continue;
    }
  }
  return payloads;
}
