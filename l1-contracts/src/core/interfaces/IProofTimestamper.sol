// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

interface IProofTimestamper {
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external;

  function provenInTime(uint256 _checkpoint, uint256 _deadline) external view returns (bool);

  function firstCheckpoints(Epoch _epoch) external view returns (uint256);

  function ROLLUP() external view returns (IRollup);
}
