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
  uint32 argsLen;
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

struct ProvenRequest {
  RelayRequest request;
  OutboxWitness outbox;
}

struct RelayReceipt {
  address relayer;
  uint96 gasPayment;
}

library RelayLib {
  uint256 internal constant OVERHEAD_GAS = 74_000;
  uint256 internal constant CALL_ACCESS_GAS = 5300;
  uint256 internal constant PRECONDITION_OVERHEAD_GAS = 12_700;
  uint256 internal constant OVERHEAD_GAS_PER_ARGS_BYTE = 17;
  uint256 internal constant FLOOR_GAS_PER_ARGS_BYTE = 40;

  function requestId(RelayRequest calldata _request) internal pure returns (bytes32) {
    return Hash.sha256ToField(abi.encode(_request));
  }

  function argsHash(bytes calldata _args) internal pure returns (bytes32) {
    return bytes32(uint256(sha256(_args)) >> 8);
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

  function paidGas(RelayRequest calldata _request, uint256 _callGas) internal pure returns (uint256) {
    uint256 argsLen = _request.argsLen;
    uint256 callGas = Math.min(_callGas, _request.gasLimit + CALL_ACCESS_GAS);
    return OVERHEAD_GAS + (_request.hasPrecondition ? PRECONDITION_OVERHEAD_GAS : 0)
      + Math.max(callGas + argsLen * OVERHEAD_GAS_PER_ARGS_BYTE, argsLen * FLOOR_GAS_PER_ARGS_BYTE);
  }

  function maxGasPayment(RelayRequest calldata _request) internal pure returns (uint256) {
    return paidGas(_request, _request.gasLimit + CALL_ACCESS_GAS) * _request.maxAztecPerGas;
  }

  function gasPayment(
    RelayRequest calldata _request,
    uint256 _callGas,
    uint256 _gasPrice,
    uint256 _baseFee,
    uint256 _ethPerFeeAsset
  ) internal pure returns (uint256) {
    uint256 gas = paidGas(_request, _callGas);
    // What the relayer's transaction pays for the gas: the base fee plus its priority fee.
    uint256 cost = _toFeeAsset(gas * _gasPrice, _ethPerFeeAsset);
    // The most the app pays at this base fee: the base fee plus its max priority fee.
    uint256 priorityCap = _toFeeAsset(gas * _baseFee, _ethPerFeeAsset) + gas * _request.maxPriorityAztecPerGas;
    // The most the app pays at any base fee.
    uint256 cap = gas * _request.maxAztecPerGas;
    // The app pays the relayer's cost, up to its two caps.
    return Math.min(Math.min(cost, priorityCap), cap);
  }

  function _toFeeAsset(uint256 _eth, uint256 _ethPerFeeAsset) private pure returns (uint256) {
    return FeeAssetValue.unwrap(PriceLib.toFeeAsset(EthValue.wrap(_eth), EthPerFeeAssetE12.wrap(_ethPerFeeAsset)));
  }
}
