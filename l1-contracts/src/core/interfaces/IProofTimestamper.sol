// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";

struct ProofRecord {
  uint64 time;
  uint64 epoch;
  uint64 start;
  uint64 prevProven;
}

interface IProofTimestamper {
  error NoProof(uint256 checkpoint);

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external;

  function proofs(uint256 _end) external view returns (ProofRecord memory);

  function firstProof(uint256 _checkpoint) external view returns (uint256);

  function ROLLUP() external view returns (IRollup);
}
