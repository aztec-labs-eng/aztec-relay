// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  EthPerFeeAssetE12,
  EthValue,
  FeeAssetValue,
  PriceLib
} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {Math} from "@oz/utils/math/Math.sol";

struct RelayRequest {
  bytes32 app;
  address target;
  uint32 selector;
  bytes32 argsHash;
  bool hasPrecondition;
  uint64 gasLimit;
  uint128 maxAztecPerGas;
  uint128 maxPriorityAztecPerGas;
  uint128 relayTip;
  uint64 deadline;
  uint128 latencyTip;
  uint64 latencyDeadline;
  bytes32 salt;
}

struct RelayCall {
  RelayRequest request;
  bytes args;
  // Zeroed out when the request has no precondition message.
  OutboxWitness preconditionWitness;
}

struct OutboxWitness {
  Epoch epoch;
  uint256 numCheckpointsInEpoch;
  uint256 leafIndex;
  bytes32[] path;
}

struct Claim {
  RelayRequest request;
  OutboxWitness outbox;
}

struct RelayReceipt {
  address relayer;
  uint96 gasPayment;
}

library RelayLib {
  function requestId(RelayRequest calldata _request) internal pure returns (bytes32) {
    return Hash.sha256ToField(abi.encode(_request));
  }

  function witnessArgs(uint256 _argsLength, OutboxWitness calldata _witness) internal pure returns (bytes memory) {
    return abi.encodePacked(
      Epoch.unwrap(_witness.epoch),
      _witness.numCheckpointsInEpoch,
      _witness.leafIndex,
      _argsLength + 4 * 32,
      _witness.path.length,
      _witness.path
    );
  }

  function creditContent(bytes32 _app, uint256 _amount) internal pure returns (bytes32) {
    return Hash.sha256ToField(abi.encode(_app, _amount));
  }

  function lastDeadline(RelayRequest calldata _request) internal pure returns (uint256) {
    return _request.latencyTip == 0 ? _request.deadline : Math.max(_request.deadline, _request.latencyDeadline);
  }

  function maxGasPayment(RelayRequest calldata _request) internal pure returns (uint256) {
    return uint256(_request.gasLimit) * _request.maxAztecPerGas;
  }

  function gasPayment(
    RelayRequest calldata _request,
    uint256 _gasUsed,
    uint256 _gasPrice,
    uint256 _baseFee,
    uint256 _ethPerFeeAsset
  ) internal pure returns (uint256) {
    uint256 gasUsed = Math.min(_gasUsed, _request.gasLimit);
    // What the relayer's transaction pays for the gas: the base fee plus its priority fee.
    uint256 cost = _toFeeAsset(gasUsed * _gasPrice, _ethPerFeeAsset);
    // The most the app pays at this base fee: the base fee plus its max priority fee.
    uint256 priorityCap = _toFeeAsset(gasUsed * _baseFee, _ethPerFeeAsset) + gasUsed * _request.maxPriorityAztecPerGas;
    // The most the app pays at any base fee.
    uint256 cap = gasUsed * _request.maxAztecPerGas;
    // The app pays the relayer's cost, up to its two caps.
    return Math.min(Math.min(cost, priorityCap), cap);
  }

  function _toFeeAsset(uint256 _eth, uint256 _ethPerFeeAsset) private pure returns (uint256) {
    return FeeAssetValue.unwrap(PriceLib.toFeeAsset(EthValue.wrap(_eth), EthPerFeeAssetE12.wrap(_ethPerFeeAsset)));
  }
}
