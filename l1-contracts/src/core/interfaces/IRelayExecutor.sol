// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {RelayCall, RelayReceipt} from "@core/RelayLib.sol";

interface IRelayExecutor {
  event CallExecuted(bytes32 indexed requestId, uint256 gasUsed);

  error Expired();
  error ArgsMismatch();
  error InsufficientGas();
  error CallFailed();

  function execute(RelayCall calldata _call) external returns (RelayReceipt memory);

  function executeWithoutReceipt(RelayCall calldata _call) external returns (RelayReceipt memory);

  function receipts(address _relayer, bytes32 _requestId)
    external
    view
    returns (uint64 gasUsed, uint96 baseFee, uint96 ethPerFeeAsset);

  function ROLLUP() external view returns (IRollup);
}
