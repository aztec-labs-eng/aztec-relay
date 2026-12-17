// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {RelayCall} from "@core/RelayLib.sol";

interface IRelayExecutor {
  event CallExecuted(bytes32 indexed requestId, uint256 gasUsed);

  error AlreadyExecuted();
  error Expired();
  error ArgsMismatch();
  error InsufficientGas();
  error CallFailed();

  function execute(RelayCall calldata _call) external returns (uint256 gasPayment);

  function executeWithoutReceipt(RelayCall calldata _call) external returns (uint256 gasPayment);

  function receipts(bytes32 _requestId) external view returns (address relayer, uint96 gasPayment);

  function ROLLUP() external view returns (IRollup);
}
