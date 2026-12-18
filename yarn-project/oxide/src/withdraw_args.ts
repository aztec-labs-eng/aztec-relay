import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { BufferReader } from '@aztec-labs/foundation/serialize';

import { OxideWithdrawerAbi } from '@aztec-relay/l1-contracts';

import {
  type WithdrawalFinalizationData,
  encodeFinalizationData,
  encodeLengthPrefixed,
  readFinalizationData,
  readLengthPrefixed,
} from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import { type Address, type Hex, bytesToHex, getAbiItem, hexToBytes, hexToNumber, toFunctionSelector } from 'viem';

export interface OxideWithdrawal {
  portal: Address;
  finalizationData: WithdrawalFinalizationData;
  relayerPayload: Buffer;
}

export const OXIDE_WITHDRAW_SELECTOR = hexToNumber(
  toFunctionSelector(getAbiItem({ abi: OxideWithdrawerAbi, name: 'withdraw' })),
);

export function encodeWithdrawArgs({ portal, finalizationData, relayerPayload }: OxideWithdrawal): Hex {
  return bytesToHex(
    Buffer.concat([
      EthAddress.fromString(portal).toBuffer(),
      encodeFinalizationData(finalizationData),
      encodeLengthPrefixed(relayerPayload, 'Withdrawal relayer payload'),
    ]),
  );
}

export function decodeWithdrawArgs(args: Hex): OxideWithdrawal {
  const reader = new BufferReader(Buffer.from(hexToBytes(args)));
  const withdrawal = {
    portal: EthAddress.fromBuffer(reader.readBytes(20)).toString(),
    finalizationData: readFinalizationData(reader),
    relayerPayload: readLengthPrefixed(reader),
  };
  if (!reader.isEmpty()) {
    throw new Error('Trailing bytes in Oxide withdrawal arguments.');
  }
  return withdrawal;
}
