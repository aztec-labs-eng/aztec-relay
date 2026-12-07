import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { FieldReader } from '@aztec-labs/foundation/serialize';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';
import { type Tx, TxHash } from '@aztec-labs/stdlib/tx';

import { type Address, type Hex, bytesToHex, hexToBytes } from 'viem';

import { RELAY_CALLDATA_SIZES, type RelayCalldataSize, packCalldata, unpackCalldata } from './calldata.js';
import { type RelayRequest, computeCalldataHash, computeSelector } from './request.js';

const DEBIT_FIELDS = 2;
const RELAY_PAYLOAD_FIELDS = 15;

export interface RelayRequestParams {
  target: Address;
  calldata: Hex;
  preconditionMessage?: Hex;
  preconditionMessageTx?: TxHash;
  gasLimit: bigint;
  maxAztecPerGas: bigint;
  relayTip: bigint;
  deadline: bigint;
  latencyTip: bigint;
  latencyDeadline: bigint;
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
    selector: computeSelector(params.calldata),
    calldataHash: computeCalldataHash(params.calldata),
    gasLimit: params.gasLimit,
    maxAztecPerGas: params.maxAztecPerGas,
    relayTip: params.relayTip,
    deadline: params.deadline,
    latencyTip: params.latencyTip,
    latencyDeadline: params.latencyDeadline,
    salt: params.salt,
  };
}

// The ledger function that takes the request, and its arguments: `ledger.methods[method](...args)`.
export function toRequestRelayCall(params: RelayRequestParams) {
  const calldata = Buffer.from(hexToBytes(params.calldata));
  const fields = packCalldata(calldata);
  return {
    method: `request_relay_${fields.length as RelayCalldataSize}_fields`,
    args: [
      // The keys are the fields of `RelayParams` in the ledger.
      /* eslint-disable camelcase */
      {
        target: EthAddress.fromString(params.target),
        selector: computeSelector(params.calldata),
        calldata_hash: Fr.fromHexString(computeCalldataHash(params.calldata)),
        calldata_len: calldata.length,
        precondition_message:
          params.preconditionMessage === undefined ? undefined : Fr.fromHexString(params.preconditionMessage),
        precondition_message_tx: params.preconditionMessageTx?.hash,
        gas_limit: params.gasLimit,
        max_aztec_per_gas: params.maxAztecPerGas,
        relay_tip: params.relayTip,
        deadline: params.deadline,
        latency_tip: params.latencyTip,
        latency_deadline: params.latencyDeadline,
        salt: Fr.fromHexString(params.salt),
      },
      /* eslint-enable camelcase */
      fields,
    ],
  } as const;
}

function readOption<T>(reader: FieldReader, map: (value: Fr) => T): T | undefined {
  const isSome = reader.readBoolean();
  const value = reader.readField();
  return isSome ? map(value) : undefined;
}

// The caller must still check each request against the L2-to-L1 messages of the tx.
export function decodeRelayRequests(tx: Tx, ledger: AztecAddress, debitSelector: FunctionSelector): DecodedRequest[] {
  const requests: DecodedRequest[] = [];
  for (const { request, calldata: values } of tx.getPublicCallRequestsWithCalldata()) {
    // The calldata size of a request is what the call carries after the selector, the debit and the payload.
    const size = values.length - 1 - DEBIT_FIELDS - RELAY_PAYLOAD_FIELDS;
    if (
      !request.contractAddress.equals(ledger) ||
      !request.msgSender.equals(ledger) ||
      !(RELAY_CALLDATA_SIZES as readonly number[]).includes(size) ||
      !values[0].equals(debitSelector.toField())
    ) {
      continue;
    }
    try {
      const reader = new FieldReader(values, 1);
      const app = AztecAddress.fromFieldUnsafe(reader.readField());
      reader.skip(1);
      const target = EthAddress.fromField(reader.readField()).toString();
      const selector = reader.readU32();
      const calldataHash = reader.readField().toString();
      const calldataLen = reader.readU32();
      const preconditionMessage = readOption(reader, message => message.toString());
      const preconditionMessageTx = readOption(reader, TxHash.fromField);
      const gasLimit = reader.readField().toBigInt();
      const maxAztecPerGas = reader.readField().toBigInt();
      const relayTip = reader.readField().toBigInt();
      const deadline = reader.readField().toBigInt();
      const latencyTip = reader.readField().toBigInt();
      const latencyDeadline = reader.readField().toBigInt();
      const salt = reader.readField().toString();
      const calldata = bytesToHex(unpackCalldata(reader.readFieldArray(size), calldataLen));
      // The ledger takes the selector and the calldata hash from the app and does not check them.
      if (computeSelector(calldata) !== selector || computeCalldataHash(calldata) !== calldataHash) {
        continue;
      }
      requests.push({
        app,
        params: {
          target,
          calldata,
          preconditionMessage,
          preconditionMessageTx,
          gasLimit,
          maxAztecPerGas,
          relayTip,
          deadline,
          latencyTip,
          latencyDeadline,
          salt,
        },
      });
    } catch {
      continue;
    }
  }
  return requests;
}
