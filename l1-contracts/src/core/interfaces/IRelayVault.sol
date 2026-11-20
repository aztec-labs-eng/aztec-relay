// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ClaimItem, ExecuteAndClaimItem, OutboxWitness, RelayRequest} from "@core/RelayLib.sol";

interface IRelayVault {
  event Credited(bytes32 indexed app, uint256 amount, bytes32 messageHash, uint256 messageIndex);
  event Claimed(bytes32 indexed requestId, address indexed relayer, uint256 payment);
  event Refunded(bytes32 indexed requestId, uint256 amount);

  error NotDeployer();
  error AlreadyInitialized();
  error NotInitialized();
  error CalldataMismatch(uint256 index);
  error GasLimitTooLow(uint256 index);
  error ReceiptNotFound(uint256 index);
  error ReceiptAfterDeadline(uint256 index, uint256 time);
  error RefundTooEarly();
  error NothingToPush();

  function initialize(bytes32 _ledger) external;

  function deposit(bytes32 _app, uint256 _amount) external;

  function claim(address _relayer, ClaimItem[] calldata _items) external returns (uint256 total);

  function executeAndClaim(ExecuteAndClaimItem[] calldata _items) external returns (uint256 total);

  function refund(RelayRequest calldata _request, OutboxWitness calldata _witness) external;

  function pushRemainder(bytes32 _app) external;

  function ledger() external view returns (bytes32);

  function remainders(bytes32 _app) external view returns (uint256);
}
