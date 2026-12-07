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

struct ReceiptWitness {
  bytes32 receiptsRoot;
  uint256 gasUsed;
  uint256 leafIndex;
  bytes32[] path;
}

struct Claim {
  RelayRequest request;
  OutboxWitness outbox;
  ReceiptWitness receipt;
}

struct Execution {
  RelayRequest request;
  bytes args;
  // Zeroed out when the request has no precondition message.
  OutboxWitness preconditionWitness;
  OutboxWitness outbox;
}

struct LatencyTipClaim {
  RelayRequest request;
  OutboxWitness outbox;
}

enum Payout {
  None,
  Relay,
  LatencyTip
}

struct HalfPaid {
  Payout paid;
  uint64 epoch;
  uint8 indexInEpoch;
}

library RelayLib {
  error BatchOverflow();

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

  function gasPayment(RelayRequest calldata _request, uint256 _gasUsed, uint256 _baseFee, uint256 _ethPerFeeAsset)
    internal
    pure
    returns (uint256)
  {
    uint256 gasUsed = Math.min(_gasUsed, _request.gasLimit);
    uint256 cost = FeeAssetValue.unwrap(
      PriceLib.toFeeAsset(EthValue.wrap(gasUsed * _baseFee), EthPerFeeAssetE12.wrap(_ethPerFeeAsset))
    );
    return Math.min(cost, gasUsed * _request.maxAztecPerGas);
  }

  function receiptLeaf(bytes32 _requestId, uint256 _gasUsed) internal pure returns (bytes32) {
    return keccak256(bytes.concat(keccak256(abi.encode(_requestId, _gasUsed))));
  }

  function batchKey(address _relayer, bytes32 _receiptsRoot) internal pure returns (bytes32) {
    return keccak256(abi.encode(_relayer, _receiptsRoot));
  }

  function packBatch(uint256 _baseFee, uint256 _ethPerFeeAsset) internal pure returns (uint256) {
    require(_baseFee < 1 << 96 && _ethPerFeeAsset < 1 << 96, BatchOverflow());
    return _baseFee | (_ethPerFeeAsset << 96);
  }

  function unpackBatch(uint256 _packed) internal pure returns (uint256 baseFee, uint256 ethPerFeeAsset) {
    baseFee = uint96(_packed);
    ethPerFeeAsset = _packed >> 96;
  }

  function merkleRoot(bytes32[] memory _leaves) internal pure returns (bytes32) {
    uint256 n = _leaves.length;
    uint256 width = 1;
    while (width < n) {
      width <<= 1;
    }
    while (width > 1) {
      for (uint256 i = 0; i < width / 2; i++) {
        bytes32 left = 2 * i < n ? _leaves[2 * i] : bytes32(0);
        bytes32 right = 2 * i + 1 < n ? _leaves[2 * i + 1] : bytes32(0);
        _leaves[i] = keccak256(abi.encode(left, right));
      }
      n = (n + 1) / 2;
      width /= 2;
    }
    return _leaves[0];
  }

  function verify(bytes32 _leaf, uint256 _index, bytes32[] calldata _path, bytes32 _root) internal pure returns (bool) {
    bytes32 node = _leaf;
    for (uint256 i = 0; i < _path.length; i++) {
      node = (_index >> i) & 1 == 0 ? keccak256(abi.encode(node, _path[i])) : keccak256(abi.encode(_path[i], node));
    }
    return node == _root;
  }
}
