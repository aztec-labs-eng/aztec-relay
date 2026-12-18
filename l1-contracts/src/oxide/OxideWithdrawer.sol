// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOxidePortal} from "@oxide-l1/core/interfaces/IOxidePortal.sol";

/// @notice Runs a relay request's Oxide withdrawal.
/// @dev A request cannot target the portal: `withdraw` takes dynamic payloads, and the enclave signature,
/// `withdrawalId` and `checkpointNumber` only exist after the L2 tx. The relayer appends those to the witness path.
/// Costs ~3.7k L1 gas more than calling the portal directly. Dropping it is explored in
/// https://linear.app/aztec-labs/issue/OX-2678/oxide-cleanup-to-do-upon-next-zkmoney-migration
contract OxideWithdrawer {
  uint256 internal constant PORTAL = 4;
  uint256 internal constant EXECUTOR = 24;
  uint256 internal constant AMOUNT = 44;
  uint256 internal constant PROVER_TIP = 60;
  uint256 internal constant RANDOMNESS = 76;
  uint256 internal constant USER_PAYLOAD = 172;
  uint256 internal constant FINALIZATION_WORDS = 4;

  function withdraw() external {
    bytes4 selector = IOxidePortal.withdraw.selector;
    // Builds the portal's `withdraw` calldata from the packed args and the witness, then calls the portal.
    // Gas for a 100-byte payload and 15 path siblings: ~8.3k in plain Solidity, ~1.1k here.
    assembly {
      mstore(0x00, shr(224, selector))
      mstore(0x20, 0x20)
      mstore(0x40, shr(96, calldataload(EXECUTOR)))
      mstore(0x80, shr(128, calldataload(AMOUNT)))
      mstore(0xa0, shr(128, calldataload(PROVER_TIP)))
      mstore(0xc0, calldataload(RANDOMNESS))
      mstore(0xe0, 0x1c0)
      let userLength := shr(240, calldataload(USER_PAYLOAD))
      let relayerOffset := add(0x1e0, and(add(userLength, 31), not(31)))
      mstore(0x100, relayerOffset)
      let relayer := add(add(USER_PAYLOAD, 2), userLength)
      let relayerLength := shr(240, calldataload(relayer))
      let witness := add(add(relayer, 2), relayerLength)
      calldatacopy(0x120, witness, 0x60)
      let pathOffset := add(add(relayerOffset, 0x20), and(add(relayerLength, 31), not(31)))
      mstore(0x180, pathOffset)
      let siblings := shl(5, sub(calldataload(add(witness, 0x80)), FINALIZATION_WORDS))
      let finalization := add(add(witness, 0xa0), siblings)
      calldatacopy(0x1a0, finalization, 0x40)
      let signatureOffset := add(add(pathOffset, 0x20), siblings)
      mstore(0x1e0, signatureOffset)

      mstore(0x200, userLength)
      calldatacopy(0x220, add(USER_PAYLOAD, 2), userLength)
      pop(staticcall(gas(), 0x02, 0x220, userLength, 0x60, 0x20))
      mstore(0x60, shr(8, mload(0x60)))

      mstore(add(0x40, relayerOffset), relayerLength)
      calldatacopy(add(0x60, relayerOffset), add(relayer, 2), relayerLength)

      mstore(add(0x40, pathOffset), shr(5, siblings))
      calldatacopy(add(0x60, pathOffset), add(witness, 0xa0), siblings)

      let signature := add(0x40, signatureOffset)
      let yParityAndS := calldataload(add(finalization, 0x60))
      mstore(signature, 65)
      mstore(add(signature, 0x20), calldataload(add(finalization, 0x40)))
      mstore(add(signature, 0x40), shr(1, shl(1, yParityAndS)))
      mstore8(add(signature, 0x60), add(27, shr(255, yParityAndS)))

      if iszero(call(gas(), shr(96, calldataload(PORTAL)), 0, 0x1c, add(signatureOffset, 0xa4), 0, 0)) {
        returndatacopy(0, 0, returndatasize())
        revert(0, returndatasize())
      }
    }
  }
}
