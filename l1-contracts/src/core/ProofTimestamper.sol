// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IProofTimestamper, ProofRecord} from "@core/interfaces/IProofTimestamper.sol";

/// @notice Passes each epoch proof on to the Rollup and records when it landed. The Rollup keeps no time of a
/// proof, and the `RelayVault` pays a latency tip only for a proof that landed by the tip's deadline.
/// @dev The prover node sends its proofs here, not to the Rollup.
contract ProofTimestamper is IProofTimestamper {
  IRollup public immutable ROLLUP;

  mapping(uint256 end => ProofRecord) internal records;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    ChainTips memory tips = ROLLUP.getTips();
    if (tips.proven < _args.end) {
      // The proof moves the proven tip, so this is when the checkpoints after the old tip got proven.
      ROLLUP.submitEpochRootProof(_args);
      // We store the epoch as the Rollup forgets old checkpoints' epochs, and a latency tip can be claimed later.
      records[_args.end] = ProofRecord({
        time: uint64(block.timestamp),
        epoch: uint64(Epoch.unwrap(ROLLUP.getEpochForCheckpoint(_args.start))),
        start: uint64(_args.start),
        prevProven: uint64(tips.proven)
      });
    } else if (_endsEpoch(_args.end, tips.pending)) {
      // Another proof got there first. A full-epoch proof still earns the prover a share of the epoch rewards, but
      // it proves nothing new, so it gets no time. A partial proof earns nothing and is dropped.
      ROLLUP.submitEpochRootProof(_args);
    }
  }

  function proofs(uint256 _end) external view returns (ProofRecord memory) {
    return records[_end];
  }

  function firstProof(uint256 _checkpoint) external view returns (uint256) {
    for (uint256 end = _checkpoint; end < _checkpoint + Constants.MAX_CHECKPOINTS_PER_EPOCH; end++) {
      ProofRecord memory record = records[end];
      if (record.time != 0) {
        require(record.prevProven < _checkpoint, NoProof(_checkpoint));
        return end;
      }
    }
    revert NoProof(_checkpoint);
  }

  function _endsEpoch(uint256 _end, uint256 _pending) internal view returns (bool) {
    Epoch epoch = ROLLUP.getEpochForCheckpoint(_end);
    if (_end < _pending) {
      return ROLLUP.getEpochForCheckpoint(_end + 1) > epoch;
    }
    return IValidatorSelection(address(ROLLUP)).getCurrentEpoch() > epoch;
  }
}
