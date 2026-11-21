import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { FieldReader } from '@aztec-labs/foundation/serialize';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';
import { type Tx, TxHash } from '@aztec-labs/stdlib/tx';

import { type Address, type Hex, bytesToHex, hexToBytes } from 'viem';

import { RELAY_CALLDATA_FIELDS, packCalldata, unpackCalldata } from './calldata.js';
import { type RelayRequest, computeCalldataHash } from './request.js';

const DEBIT_FIELDS = 2;
const RELAY_PAYLOAD_FIELDS = 11;

export interface RelayRequestParams {
  target: Address;
  calldata: Hex;
  preconditionMessage?: Hex;
  preconditionMessageTx?: TxHash;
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
): [EthAddress, number, Fr[], Fr | undefined, Fr | undefined, bigint, bigint, bigint, bigint, Fr] {
  const calldata = Buffer.from(hexToBytes(params.calldata));
  return [
    EthAddress.fromString(params.target),
    calldata.length,
    packCalldata(calldata),
    params.preconditionMessage === undefined ? undefined : Fr.fromHexString(params.preconditionMessage),
    params.preconditionMessageTx?.hash,
    params.gas,
    params.maxAztecPerGas,
    params.tip,
    params.deadline,
    Fr.fromHexString(params.salt),
  ];
}

function readOption<T>(reader: FieldReader, map: (value: Fr) => T): T | undefined {
  const isSome = reader.readBoolean();
  const value = reader.readField();
  return isSome ? map(value) : undefined;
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
    try {
      const reader = new FieldReader(values, 1);
      const app = AztecAddress.fromFieldUnsafe(reader.readField());
      reader.skip(1);
      const target = EthAddress.fromField(reader.readField()).toString();
      const calldataLen = reader.readU32();
      const preconditionMessage = readOption(reader, message => message.toString());
      const preconditionMessageTx = readOption(reader, TxHash.fromField);
      const gas = reader.readField().toBigInt();
      const maxAztecPerGas = reader.readField().toBigInt();
      const tip = reader.readField().toBigInt();
      const deadline = reader.readField().toBigInt();
      const salt = reader.readField().toString();
      const calldata = bytesToHex(unpackCalldata(reader.readFieldArray(RELAY_CALLDATA_FIELDS), calldataLen));
      requests.push({
        app,
        params: {
          target,
          calldata,
          preconditionMessage,
          preconditionMessageTx,
          gas,
          maxAztecPerGas,
          tip,
          deadline,
          salt,
        },
      });
    } catch {
      continue;
    }
  }
  return requests;
}
