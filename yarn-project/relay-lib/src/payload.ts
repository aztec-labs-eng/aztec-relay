import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { FieldReader } from '@aztec-labs/foundation/serialize';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';
import { type Tx, TxHash } from '@aztec-labs/stdlib/tx';

import { type Address, type Hex, bytesToHex, hexToBytes, size, toHex } from 'viem';

import { RELAY_ARGS_SIZES, type RelayArgsSize, packArgs, unpackArgs } from './args.js';
import { type RelayRequest, computeArgsHash } from './request.js';

const DEBIT_FIELDS = 15;
const PRECONDITION_FIELDS = 4;

export interface RelayRequestParams {
  target: Address;
  selector: number;
  args: Hex;
  preconditionMessage?: Hex;
  preconditionMessageTx?: TxHash;
  gasLimit: bigint;
  maxAztecPerGas: bigint;
  maxPriorityAztecPerGas: bigint;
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

export interface RelayRequestedEvent {
  request: {
    app: AztecAddress;
    target: EthAddress;
    selector: bigint;
    args_hash: bigint;
    args_len: bigint;
    has_precondition: boolean;
    gas_limit: bigint;
    max_aztec_per_gas: bigint;
    max_priority_aztec_per_gas: bigint;
    relay_tip: bigint;
    deadline: bigint;
    latency_tip: bigint;
    latency_deadline: bigint;
    salt: bigint;
  };
}

export function fromRelayRequestedEvent({ request }: RelayRequestedEvent): RelayRequest {
  return {
    app: request.app.toString(),
    target: request.target.toString(),
    selector: Number(request.selector),
    argsHash: toHex(request.args_hash, { size: 32 }),
    argsLen: Number(request.args_len),
    hasPrecondition: request.has_precondition,
    gasLimit: request.gas_limit,
    maxAztecPerGas: request.max_aztec_per_gas,
    maxPriorityAztecPerGas: request.max_priority_aztec_per_gas,
    relayTip: request.relay_tip,
    deadline: request.deadline,
    latencyTip: request.latency_tip,
    latencyDeadline: request.latency_deadline,
    salt: toHex(request.salt, { size: 32 }),
  };
}

export function toRelayRequest(app: AztecAddress, params: RelayRequestParams): RelayRequest {
  return {
    app: app.toString(),
    target: params.target,
    selector: params.selector,
    argsHash: computeArgsHash(params.args),
    argsLen: size(params.args),
    hasPrecondition: params.preconditionMessage !== undefined,
    gasLimit: params.gasLimit,
    maxAztecPerGas: params.maxAztecPerGas,
    maxPriorityAztecPerGas: params.maxPriorityAztecPerGas,
    relayTip: params.relayTip,
    deadline: params.deadline,
    latencyTip: params.latencyTip,
    latencyDeadline: params.latencyDeadline,
    salt: params.salt,
  };
}

// The ledger function that takes the request, and its arguments: `ledger.methods[method](...args)`.
export function toRequestRelayCall(params: RelayRequestParams) {
  const args = Buffer.from(hexToBytes(params.args));
  const fields = packArgs(args);
  return {
    method: `request_relay_${fields.length as RelayArgsSize}_fields`,
    args: [
      // The keys are the fields of `RelayParams` in the ledger.
      /* eslint-disable camelcase */
      {
        target: EthAddress.fromString(params.target),
        selector: params.selector,
        args_hash: Fr.fromHexString(computeArgsHash(params.args)),
        args_len: args.length,
        precondition_message:
          params.preconditionMessage === undefined ? undefined : Fr.fromHexString(params.preconditionMessage),
        precondition_message_tx: params.preconditionMessageTx?.hash,
        gas_limit: params.gasLimit,
        max_aztec_per_gas: params.maxAztecPerGas,
        max_priority_aztec_per_gas: params.maxPriorityAztecPerGas,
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
    // The size of a request's arguments is what the call carries after the selector, the debit and the precondition.
    const size = values.length - 1 - DEBIT_FIELDS - PRECONDITION_FIELDS;
    if (
      !request.contractAddress.equals(ledger) ||
      !request.msgSender.equals(ledger) ||
      !(RELAY_ARGS_SIZES as readonly number[]).includes(size) ||
      !values[0].equals(debitSelector.toField())
    ) {
      continue;
    }
    try {
      const reader = new FieldReader(values, 1);
      const app = AztecAddress.fromFieldUnsafe(reader.readField());
      const target = EthAddress.fromField(reader.readField()).toString();
      const selector = reader.readU32();
      const argsHash = reader.readField().toString();
      const argsLen = reader.readU32();
      reader.skip(1);
      const gasLimit = reader.readField().toBigInt();
      const maxAztecPerGas = reader.readField().toBigInt();
      const maxPriorityAztecPerGas = reader.readField().toBigInt();
      const relayTip = reader.readField().toBigInt();
      const deadline = reader.readField().toBigInt();
      const latencyTip = reader.readField().toBigInt();
      const latencyDeadline = reader.readField().toBigInt();
      const salt = reader.readField().toString();
      reader.skip(1);
      const preconditionMessage = readOption(reader, message => message.toString());
      const preconditionMessageTx = readOption(reader, TxHash.fromField);
      const args = bytesToHex(unpackArgs(reader.readFieldArray(size), argsLen));
      // The ledger takes the args hash from the app and does not check it.
      if (computeArgsHash(args) !== argsHash) {
        continue;
      }
      requests.push({
        app,
        params: {
          target,
          selector,
          args,
          preconditionMessage,
          preconditionMessageTx,
          gasLimit,
          maxAztecPerGas,
          maxPriorityAztecPerGas,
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
