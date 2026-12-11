// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {RelayCall} from "@core/RelayLib.sol";

interface IRelayExecutor {
  event CallExecuted(bytes32 indexed requestId, uint256 gasUsed);
  event BatchExecuted(address indexed relayer, uint256 slot, bytes32 receiptsRoot, uint256 batch);

  error EmptyBatch();
  error Expired(uint256 index);
  error ArgsMismatch(uint256 index);
  error InsufficientGas(uint256 index);
  error CallFailed(uint256 index);

  function executeBatch(RelayCall[] calldata _calls, uint256 _slot)
    external
    returns (bytes32 root, uint256[] memory gasUsed, uint256 batch);

  function execute(RelayCall[] calldata _calls) external returns (bytes32 root, uint256[] memory gasUsed, uint256 batch);

  function receipts(address _relayer, uint256 _slot) external view returns (bytes32);

  function ROLLUP() external view returns (IRollup);
}
