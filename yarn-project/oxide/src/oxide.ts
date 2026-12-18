import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import type { OutboxWitness, RelayRequestParams } from '@aztec-relay/relay-lib';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { resolveArchive, resolveWithdrawalArchive } from '@oxide/oxide-client/archive_ref.js';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';
import { portalInboxMessageLog } from '@oxide/oxide-client/l1_to_l2_history.js';
import { resolveWithdrawal, signWithdrawalFinalization } from '@oxide/oxide-client/utils/withdrawal.js';
import {
  type Address,
  type Chain,
  type PublicClient,
  type Transport,
  isAddressEqual,
  numberToHex,
  signatureToCompactSignature,
} from 'viem';

import { OXIDE_WITHDRAW_SELECTOR, decodeWithdrawArgs } from './withdraw_args.js';

export interface OxideConfig {
  enclaveUrl: string;
  withdrawer: Address;
  node: AztecNode;
  l1: PublicClient<Transport, Chain>;
}

const ENCLAVE_TIMEOUT_MS = 10_000;

export function createOxide({ enclaveUrl, withdrawer, node, l1 }: OxideConfig) {
  const isWithdrawal = (params: RelayRequestParams) =>
    isAddressEqual(params.target, withdrawer) && params.selector === OXIDE_WITHDRAW_SELECTOR;

  const addFinalizationSignature = async (
    params: RelayRequestParams,
    messageTx: TxHash,
    witness: OutboxWitness,
  ): Promise<OutboxWitness> => {
    const { portal: portalAddress, finalizationData } = decodeWithdrawArgs(params.args);
    const portal = new OxidePortalContract(l1, portalAddress);
    const signer = await FleetSigner.connect(enclaveUrl, portal, {
      timeouts: { attestationMs: ENCLAVE_TIMEOUT_MS, operationMs: ENCLAVE_TIMEOUT_MS },
      maxAttempts: 1,
    });
    const context = {
      chain: node,
      portal,
      signer,
      l2Token: await portal.getL2Token(),
      l1ToL2Messages: portalInboxMessageLog(portal),
    };
    const withdrawal = await resolveWithdrawal(context, { txHash: messageTx, finalizationData });
    const archive = await resolveArchive(node, await resolveWithdrawalArchive(portal, node, messageTx));
    const { withdrawalId, signature } = await signWithdrawalFinalization(context, {
      txHash: messageTx,
      anchorBlockHash: withdrawal.anchorBlockHash,
      withdrawalSignature: finalizationData.withdrawalSignature,
      archive,
      messageHash: withdrawal.messageHash,
    });
    return {
      ...witness,
      path: [
        ...witness.path,
        numberToHex(archive.checkpointNumber, { size: 32 }),
        withdrawalId.toString(),
        signature.r.toString(),
        signatureToCompactSignature({
          r: signature.r.toString(),
          s: signature.s.toString(),
          v: BigInt(signature.v),
        }).yParityAndS,
      ],
    };
  };

  return { isWithdrawal, addFinalizationSignature };
}
