// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

interface IProofTimestamper {
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external;

  function firstRecordedProof(Epoch _epoch, uint256 _checkpointIndex)
    external
    view
    returns (uint256 time, uint256 checkpoint);

  function ROLLUP() external view returns (IRollup);
}
