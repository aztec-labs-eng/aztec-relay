// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IProofTimestamper} from "@core/interfaces/IProofTimestamper.sol";

/// @notice Passes each epoch proof on to the Rollup and records when it landed. The Rollup keeps no time of a
/// proof, and the `RelayVault` pays a latency tip only for a proof that landed by the tip's deadline.
/// @dev The prover node sends its proofs here, not to the Rollup.
contract ProofTimestamper is IProofTimestamper {
  IRollup public immutable ROLLUP;

  mapping(uint256 checkpoint => uint256 time) public proofTimes;
  mapping(Epoch epoch => uint256 checkpoint) public firstCheckpoints;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    ChainTips memory tips = ROLLUP.getTips();
    if (tips.proven < _args.end) {
      // The proof moves the proven tip, so this is when its last checkpoint got proven.
      ROLLUP.submitEpochRootProof(_args);
      proofTimes[_args.end] = block.timestamp;
      // We store this info as the Rollup forgets old checkpoints' epochs, and a latency tip can be claimed later.
      firstCheckpoints[ROLLUP.getEpochForCheckpoint(_args.start)] = _args.start;
    } else if (_endsEpoch(_args.end, tips.pending)) {
      // Another proof got there first. A full-epoch proof still earns the prover a share of the epoch rewards, but
      // it proves nothing new, so it gets no time. A partial proof earns nothing and is dropped.
      ROLLUP.submitEpochRootProof(_args);
    }
  }

  function provenInTime(uint256 _checkpoint, uint256 _deadline) external view returns (bool) {
    for (uint256 i = 0; i < Constants.MAX_CHECKPOINTS_PER_EPOCH; i++) {
      uint256 time = proofTimes[_checkpoint + i];
      if (time != 0 && time <= _deadline) {
        return true;
      }
    }
    return false;
  }

  function _endsEpoch(uint256 _end, uint256 _pending) internal view returns (bool) {
    Epoch epoch = ROLLUP.getEpochForCheckpoint(_end);
    if (_end < _pending) {
      return ROLLUP.getEpochForCheckpoint(_end + 1) > epoch;
    }
    return IValidatorSelection(address(ROLLUP)).getCurrentEpoch() > epoch;
  }
}
