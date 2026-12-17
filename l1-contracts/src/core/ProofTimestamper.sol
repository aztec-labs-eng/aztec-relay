// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IProofTimestamper} from "@core/interfaces/IProofTimestamper.sol";

/// @notice Passes each epoch proof on to the Rollup and records when it landed. The Rollup keeps no time of a
/// proof, and the `RelayVault` pays a latency tip only for a proof that landed by the tip's deadline.
/// @dev The prover node sends its proofs here, not to the Rollup.
contract ProofTimestamper is IProofTimestamper {
  struct ProofRecord {
    uint64 time;
    uint64 firstCheckpoint;
    uint64 lastCheckpoint;
  }

  IRollup public immutable ROLLUP;

  mapping(Epoch epoch => mapping(uint256 index => ProofRecord)) internal records;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    ChainTips memory tips = ROLLUP.getTips();
    if (tips.proven < _args.end) {
      // The proof moves the proven tip, so this is when its last checkpoint got proven.
      ROLLUP.submitEpochRootProof(_args);
      // A scan, not an array: an array's length would take a second slot.
      mapping(uint256 index => ProofRecord) storage proofs = records[ROLLUP.getEpochForCheckpoint(_args.start)];
      uint256 index = 0;
      while (proofs[index].time != 0) {
        index++;
      }
      proofs[index] = ProofRecord({
        time: uint64(block.timestamp), firstCheckpoint: uint64(_args.start), lastCheckpoint: uint64(_args.end)
      });
    } else if (_endsEpoch(_args.end, tips.pending)) {
      // Another proof got there first. A full-epoch proof still earns the prover a share of the epoch rewards, but
      // it proves nothing new, so it gets no time. A partial proof earns nothing and is dropped.
      ROLLUP.submitEpochRootProof(_args);
    }
  }

  function firstRecordedProof(Epoch _epoch, uint256 _checkpointIndex)
    external
    view
    returns (uint256 time, uint256 checkpoint)
  {
    mapping(uint256 index => ProofRecord) storage proofs = records[_epoch];
    for (uint256 i = 0;; i++) {
      ProofRecord memory record = proofs[i];
      checkpoint = record.firstCheckpoint + _checkpointIndex;
      if (record.time == 0 || checkpoint <= record.lastCheckpoint) {
        return (record.time, checkpoint);
      }
    }
  }

  function _endsEpoch(uint256 _end, uint256 _pending) internal view returns (bool) {
    Epoch epoch = ROLLUP.getEpochForCheckpoint(_end);
    if (_end < _pending) {
      return ROLLUP.getEpochForCheckpoint(_end + 1) > epoch;
    }
    return IValidatorSelection(address(ROLLUP)).getCurrentEpoch() > epoch;
  }
}
