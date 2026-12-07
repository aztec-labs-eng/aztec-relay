// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {RelayCall} from "@core/RelayLib.sol";

interface IRelayExecutor {
  event CallExecuted(bytes32 indexed requestId, uint256 gasUsed);
  event BatchExecuted(address indexed relayer, bytes32 receiptsRoot);

  error EmptyBatch();
  error Expired(uint256 index);
  error CalldataMismatch(uint256 index);
  error SelectorMismatch(uint256 index);
  error InsufficientGas(uint256 index);
  error CallFailed(uint256 index);

  function executeBatch(RelayCall[] calldata _calls)
    external
    returns (bytes32 root, uint256[] memory gasUsed, uint256 batch);

  function batches(bytes32 _batchKey) external view returns (uint256);

  function ROLLUP() external view returns (IRollup);
}
