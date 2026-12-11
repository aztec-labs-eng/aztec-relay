// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

contract MockRollupStorage {
  uint256 internal tips;
  mapping(uint256 checkpoint => uint256 encoded) internal firstProvenBy;
  mapping(uint256 checkpoint => uint256 header) internal feeHeaders;
  mapping(uint256 checkpoint => uint256 epoch) internal epochs;
  uint256 internal genesis;
}

contract MockRollupExt is MockRollupStorage {
  function ethPerFeeAssetAt(uint256 _checkpoint) external view returns (uint256) {
    return feeHeaders[_checkpoint];
  }

  function epochFor(uint256 _checkpoint) external view returns (uint256) {
    require(_checkpoint <= uint128(tips));
    return epochs[_checkpoint];
  }

  function firstProvenByOf(uint256 _checkpoint) external view returns (address) {
    uint256 proven = tips >> 128;
    require(0 < _checkpoint && _checkpoint <= proven);
    for (uint256 i = _checkpoint; i <= proven; i++) {
      uint256 encoded = firstProvenBy[i];
      if (encoded != 0) {
        return address(uint160(encoded));
      }
    }
    revert();
  }
}

contract MockRollup is MockRollupStorage {
  address internal immutable EXT;
  IERC20 internal immutable FEE_ASSET;
  address internal inbox;
  IOutbox internal outbox;

  constructor(IERC20 _feeAsset) {
    EXT = address(new MockRollupExt());
    FEE_ASSET = _feeAsset;
    genesis = block.timestamp;
  }

  function setMessageBoxes(address _inbox, IOutbox _outbox) external {
    inbox = _inbox;
    outbox = _outbox;
  }

  function propose(uint256 _checkpoint, uint256 _epoch, uint256 _ethPerFeeAsset) external {
    tips = (tips >> 128 << 128) | _checkpoint;
    epochs[_checkpoint] = _epoch;
    feeHeaders[_checkpoint] = _ethPerFeeAsset;
  }

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    require(_args.end > tips >> 128);
    firstProvenBy[_args.end] = uint256(uint160(_args.args.proverId)) | (1 << 160);
    tips = (_args.end << 128) | uint128(tips);
    outbox.insert(Epoch.wrap(epochs[_args.start]), _args.end - _args.start + 1, _args.args.outHash);
  }

  function getEthPerFeeAsset() external returns (uint256) {
    return abi.decode(_ext(abi.encodeCall(MockRollupExt.ethPerFeeAssetAt, (uint128(tips)))), (uint256));
  }

  function getEpochForCheckpoint(uint256 _checkpoint) external returns (Epoch) {
    return Epoch.wrap(abi.decode(_ext(abi.encodeCall(MockRollupExt.epochFor, (_checkpoint))), (uint256)));
  }

  function getFirstProvenBy(uint256 _checkpoint) external returns (address) {
    return abi.decode(_ext(abi.encodeCall(MockRollupExt.firstProvenByOf, (_checkpoint))), (address));
  }

  function getTips() external view returns (ChainTips memory) {
    return ChainTips({pending: uint128(tips), proven: tips >> 128});
  }

  function getProvenCheckpointNumber() external view returns (uint256) {
    return tips >> 128;
  }

  function getCurrentEpoch() external view returns (Epoch) {
    return Epoch.wrap((block.timestamp - genesis) / (72 * 32));
  }

  function getFeeAsset() external view returns (IERC20) {
    return FEE_ASSET;
  }

  function getInbox() external view returns (address) {
    return inbox;
  }

  function getOutbox() external view returns (IOutbox) {
    return outbox;
  }

  function getVersion() external pure returns (uint256) {
    return 7;
  }

  function _ext(bytes memory _call) internal returns (bytes memory) {
    (bool ok, bytes memory ret) = EXT.delegatecall(_call);
    require(ok);
    return ret;
  }
}

contract MockToken is ERC20 {
  constructor() ERC20("Aztec", "AZTEC") {}

  function mint(address _to, uint256 _amount) external {
    _mint(_to, _amount);
  }
}

contract SweepTarget {
  mapping(bytes32 id => bool) public swept;

  function sweep(bytes32 _id) external {
    require(!swept[_id]);
    swept[_id] = true;
  }
}

contract ExitTarget {
  IOutbox internal immutable OUTBOX;
  IERC20 internal immutable UNDERLYING;
  bytes32 internal immutable L2_BRIDGE;
  uint256 internal immutable VERSION;

  constructor(IOutbox _outbox, IERC20 _underlying, bytes32 _l2Bridge, uint256 _version) {
    OUTBOX = _outbox;
    UNDERLYING = _underlying;
    L2_BRIDGE = _l2Bridge;
    VERSION = _version;
  }

  function withdraw(
    address _recipient,
    uint256 _amount,
    bool,
    Epoch _epoch,
    uint256 _numCheckpointsInEpoch,
    uint256 _leafIndex,
    bytes32[] calldata _path
  ) external {
    OUTBOX.consume(
      DataStructures.L2ToL1Msg({
        sender: DataStructures.L2Actor(L2_BRIDGE, VERSION),
        recipient: DataStructures.L1Actor(address(this), block.chainid),
        content: Hash.sha256ToField(abi.encode(_recipient, _amount))
      }),
      _epoch,
      _numCheckpointsInEpoch,
      _leafIndex,
      _path
    );
    UNDERLYING.transfer(_recipient, _amount);
  }

  function messageContent(address _recipient, uint256 _amount) external pure returns (bytes32) {
    return Hash.sha256ToField(abi.encode(_recipient, _amount));
  }
}

library OutTree {
  function build(bytes32[] memory _leaves, uint256[] memory _indices)
    internal
    pure
    returns (bytes32 root, bytes32[][] memory paths)
  {
    uint256 height = 0;
    while ((1 << height) < _leaves.length) {
      height++;
    }
    paths = new bytes32[][](_indices.length);
    for (uint256 k = 0; k < _indices.length; k++) {
      paths[k] = new bytes32[](height);
    }
    bytes32[] memory level = _leaves;
    for (uint256 h = 0; h < height; h++) {
      for (uint256 k = 0; k < _indices.length; k++) {
        paths[k][h] = level[(_indices[k] >> h) ^ 1];
      }
      bytes32[] memory next = new bytes32[](level.length / 2);
      for (uint256 i = 0; i < next.length; i++) {
        next[i] = Hash.sha256ToField(bytes.concat(level[2 * i], level[2 * i + 1]));
      }
      level = next;
    }
    root = level[0];
  }

  function messageHash(bytes32 _sender, uint256 _version, address _recipient, bytes32 _content)
    internal
    view
    returns (bytes32)
  {
    return Hash.sha256ToField(
      DataStructures.L2ToL1Msg({
        sender: DataStructures.L2Actor(_sender, _version),
        recipient: DataStructures.L1Actor(_recipient, block.chainid),
        content: _content
      })
    );
  }
}
