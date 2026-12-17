// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Claim, Execution, OutboxWitness, RelayRequest} from "@core/RelayLib.sol";

interface IRelayVault {
  event Credited(bytes32 indexed app, uint256 amount, bytes32 messageHash, uint256 messageIndex);
  event Claimed(bytes32 indexed requestId, address indexed relayer, uint256 payment);
  event Refunded(bytes32 indexed requestId, uint256 amount);
  event LatencyTipPaid(bytes32 indexed requestId, address indexed prover, uint256 amount);

  error ReceiptNotFound(uint256 index);
  error RefundTooEarly();
  error RollupMismatch();
  error NothingToPush();

  function deposit(bytes32 _app, uint256 _amount) external;

  function claim(Claim[] calldata _claims) external returns (uint256 total);

  function executeAndClaim(Execution calldata _execution) external returns (uint256 payment);

  function refund(RelayRequest calldata _request, OutboxWitness calldata _witness) external;

  function pushRemainder(bytes32 _app) external;

  function remainders(bytes32 _app) external view returns (uint256);

  function latencyTipProver(RelayRequest calldata _request, OutboxWitness calldata _witness)
    external
    view
    returns (address);
}
