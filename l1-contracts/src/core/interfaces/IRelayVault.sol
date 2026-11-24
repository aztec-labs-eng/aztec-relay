// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Claim, Execution, LatencyTipClaim, OutboxWitness, Payout, RelayRequest} from "@core/RelayLib.sol";

interface IRelayVault {
  event Credited(bytes32 indexed app, uint256 amount, bytes32 messageHash, uint256 messageIndex);
  event Claimed(bytes32 indexed requestId, address indexed relayer, uint256 payment);
  event Refunded(bytes32 indexed requestId, uint256 amount);
  event LatencyTipClaimed(bytes32 indexed requestId, address indexed prover, uint256 amount);

  error CalldataMismatch(uint256 index);
  error ReceiptNotFound(uint256 index);
  error ReceiptAfterDeadline(bytes32 requestId);
  error RefundTooEarly();
  error AlreadyPaid(bytes32 requestId);
  error NoLatencyTip(bytes32 requestId);
  error RollupMismatch();
  error NotProvenInTime(uint256 index);
  error NotFirstProver(uint256 index);
  error NothingToPush();

  function deposit(bytes32 _app, uint256 _amount) external;

  function claim(Claim[] calldata _claims) external returns (uint256 total);

  function executeAndClaim(Execution[] calldata _executions) external returns (uint256 total);

  function refund(RelayRequest calldata _request, OutboxWitness calldata _witness) external;

  function claimLatencyTips(LatencyTipClaim[] calldata _claims) external returns (uint256 total);

  function pushRemainder(bytes32 _app) external;

  function remainders(bytes32 _app) external view returns (uint256);

  function halfPaid(bytes32 _requestId) external view returns (Payout paid, uint64 epoch, uint8 indexInEpoch);
}
