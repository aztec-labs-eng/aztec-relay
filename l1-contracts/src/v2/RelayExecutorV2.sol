// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {EthPerFeeAssetE12} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {RelayCall, RelayLib, RelayRequest} from "@core/RelayLib.sol";
import {RelayLibV2} from "@v2/RelayLibV2.sol";

contract RelayExecutorV2 {
  uint256 internal constant CALL_GAS_BUFFER = 10_000;
  uint256 public constant OUT = 73;
  uint256 public constant RING = 1024;
  uint256 public constant MAX_RING = 1 << 16;
  uint256 internal constant SELF_SETTLED_FLAG = 1 << 64;
  bytes32 public constant REFUSE = keccak256("aztec-relay.RelayExecutorV2.refuse");
  uint256 internal constant ENTERED_SLOT = uint256(keccak256("aztec-relay.RelayExecutorV2.entered"));

  struct Outcome {
    bytes32 id;
    bytes32 app;
    uint256 gasUsed;
    uint256 owed;
    uint256 remainder;
    bool success;
    uint8 status;
    uint256 tip;
  }

  IRollup public immutable ROLLUP;
  uint256 public immutable MIN_ROOT_AGE;

  mapping(address payee => uint256 cursorAndSize) internal cursors;
  mapping(address payee => mapping(uint256 position => bytes32 commit)) internal ring;

  event BatchExecuted(address indexed payee, uint256 indexed position, bytes32 root, bytes outcomes);
  event RingGrown(address indexed payee, uint256 size);
  event SettleOnlyBySelf(address indexed payee);

  struct Ctx {
    uint256 baseFee;
    uint256 ethPerFeeAsset;
  }

  error EmptyBatch();
  error Expired(uint256 index);
  error ArgsMismatch(uint256 index);
  error InsufficientGas(uint256 index);
  error BadCompact(uint256 index);
  error CallRefused(uint256 index);
  error AmountTooLarge(uint256 index);
  error NestedBatch();
  error RingFull(uint256 position, uint256 freeAt);
  error BadRingSize(uint256 size);

  constructor(IRollup rollup, uint256 minRootAge) {
    ROLLUP = rollup;
    MIN_ROOT_AGE = minRootAge;
  }

  function cursor(address payee) public view returns (uint256 next, uint256 size) {
    uint256 v = cursors[payee];
    next = v & type(uint32).max;
    size = (v >> 32) & type(uint32).max;
    if (size == 0) size = RING;
  }

  function selfSettled(address payee) public view returns (bool) {
    return cursors[payee] & SELF_SETTLED_FLAG != 0;
  }

  function settleOnlyBySelf() external {
    cursors[msg.sender] |= SELF_SETTLED_FLAG;
    emit SettleOnlyBySelf(msg.sender);
  }

  function roots(address payee, uint256 position) external view returns (bytes32) {
    return ring[payee][position];
  }

  function prime(address payee, uint256 from, uint256 to) external {
    (, uint256 size) = cursor(payee);
    mapping(uint256 => bytes32) storage r = ring[payee];
    for (uint256 i = from; i < to && i < size; i++) {
      if (r[i] == bytes32(0)) r[i] = bytes32(uint256(1));
    }
  }

  function grow(uint256 size) external {
    (, uint256 old) = cursor(msg.sender);
    require(size > old && size <= MAX_RING, BadRingSize(size));
    cursors[msg.sender] = (cursors[msg.sender] & SELF_SETTLED_FLAG) | (size << 32) | old;
    emit RingGrown(msg.sender, size);
  }

  function executeBatch(RelayCall[] calldata calls)
    external
    returns (bytes32 root, uint256 position, Outcome[] memory out)
  {
    _enter();
    uint256 n = calls.length;
    require(n > 0, EmptyBatch());
    uint256 baseFee = block.basefee;
    uint256 ethPerFeeAsset = EthPerFeeAssetE12.unwrap(ROLLUP.getEthPerFeeAsset());
    bytes32[] memory leaves = new bytes32[](n);
    out = new Outcome[](n);
    for (uint256 i = 0; i < n; i++) {
      out[i] = _run(calls[i], i, baseFee, ethPerFeeAsset);
      leaves[i] =
        RelayLibV2.leaf(out[i].id, out[i].app, msg.sender, out[i].owed, out[i].remainder, out[i].status, out[i].tip);
    }
    root = RelayLib.merkleRoot(leaves);
    bytes memory packed = new bytes(n * OUT + 32);
    for (uint256 i = 0; i < n; i++) {
      _pack(packed, i, out[i].id, out[i].gasUsed, out[i].status, out[i].owed, out[i].remainder, out[i].tip);
    }
    assembly ("memory-safe") {
      mstore(packed, mul(n, OUT))
    }
    position = _record(root);
    emit BatchExecuted(msg.sender, position, root, packed);
  }

  function executeCompact(bytes calldata data) external returns (bytes32 root, uint256 position, bytes memory out) {
    _enter();
    Ctx memory ctx = Ctx(block.basefee, EthPerFeeAssetE12.unwrap(ROLLUP.getEthPerFeeAsset()));
    uint256 nApps = uint8(data[0]);
    uint256 at = 1 + nApps * 32;
    uint256 nTargets = uint8(data[at]);
    uint256 targetsAt = at + 1;
    at = targetsAt + nTargets * 24;
    uint256 count;
    for (uint256 p = at; p < data.length; count++) {
      p += 68 + uint16(bytes2(data[p + 66:p + 68]));
    }
    bytes32[] memory leaves = new bytes32[](count);
    out = new bytes(count * OUT + 32);
    uint256 n;
    while (at < data.length) {
      require(uint8(data[at]) < nApps && uint8(data[at + 1]) < nTargets, BadCompact(n));
      RelayRequest memory request;
      request.app = bytes32(data[1 + uint8(data[at]) * 32:33 + uint8(data[at]) * 32]);
      uint256 t = targetsAt + uint8(data[at + 1]) * 24;
      request.target = address(bytes20(data[t:t + 20]));
      request.selector = uint32(bytes4(data[t + 20:t + 24]));
      request.gasLimit = uint32(bytes4(data[at + 2:at + 6]));
      request.maxAztecPerGas = uint64(bytes8(data[at + 6:at + 14]));
      request.relayTip = uint96(bytes12(data[at + 14:at + 26]));
      request.deadline = uint64(bytes8(data[at + 26:at + 34]));
      request.salt = bytes32(data[at + 34:at + 66]);
      uint256 len = uint16(bytes2(data[at + 66:at + 68]));
      bytes calldata args = data[at + 68:at + 68 + len];
      at += 68 + len;
      request.argsHash = Hash.sha256ToField(args);
      bytes32 leafHash = _runCompact(request, args, n, ctx, out);
      leaves[n] = leafHash;
      n++;
    }
    require(n > 0, EmptyBatch());
    assembly ("memory-safe") {
      mstore(leaves, n)
      mstore(out, mul(n, OUT))
    }
    root = RelayLib.merkleRoot(leaves);
    position = _record(root);
    emit BatchExecuted(msg.sender, position, root, out);
  }

  function _runCompact(RelayRequest memory request, bytes calldata args, uint256 i, Ctx memory ctx, bytes memory out)
    internal
    returns (bytes32 leafHash)
  {
    require(block.timestamp <= request.deadline, Expired(i));
    require(uint256(request.gasLimit) * request.maxAztecPerGas + request.relayTip < 1 << 96, AmountTooLarge(i));
    bytes32 id = Hash.sha256ToField(abi.encode(request));
    bytes memory data = bytes.concat(bytes4(request.selector), args);
    address target = request.target;
    uint256 gasLimit = request.gasLimit;
    require(gasleft() >= gasLimit * 64 / 63 + CALL_GAS_BUFFER, InsufficientGas(i));
    uint256 before = gasleft();
    bool ok;
    assembly ("memory-safe") {
      ok := call(gasLimit, target, 0, add(data, 0x20), mload(data), 0, 0)
    }
    uint256 left = gasleft();
    if (ok) _refuse(i);
    uint8 status = _status(ok, target);
    uint256 gasUsed = before > left ? before - left : 0;
    uint256 used = gasUsed < gasLimit ? gasUsed : gasLimit;
    uint256 cost = RelayLibV2.gasPayment(used, request.maxAztecPerGas, ctx.baseFee, ctx.ethPerFeeAsset);
    uint256 owed = cost + request.relayTip;
    uint256 remainder = gasLimit * request.maxAztecPerGas - cost;
    leafHash = RelayLibV2.leaf(id, request.app, msg.sender, owed, remainder, status, request.relayTip);
    _pack(out, i, id, gasUsed, status, owed, remainder, request.relayTip);
  }

  function _run(RelayCall calldata c, uint256 i, uint256 baseFee, uint256 ethPerFeeAsset)
    internal
    returns (Outcome memory o)
  {
    RelayRequest calldata request = c.request;
    require(block.timestamp <= request.deadline, Expired(i));
    require(Hash.sha256ToField(c.args) == request.argsHash, ArgsMismatch(i));
    require(RelayLib.maxGasPayment(request) + request.relayTip + request.latencyTip < 1 << 96, AmountTooLarge(i));
    o.id = RelayLib.requestId(request);
    o.app = request.app;
    bytes memory data = bytes.concat(bytes4(request.selector), c.args);
    if (request.hasPrecondition) {
      data = bytes.concat(data, RelayLib.witnessArgs(c.args.length, c.preconditionWitness));
    }
    address target = request.target;
    uint256 gasLimit = request.gasLimit;
    require(gasleft() >= gasLimit * 64 / 63 + CALL_GAS_BUFFER, InsufficientGas(i));
    uint256 before = gasleft();
    bool ok;
    assembly ("memory-safe") {
      ok := call(gasLimit, target, 0, add(data, 0x20), mload(data), 0, 0)
    }
    uint256 left = gasleft();
    if (ok) _refuse(i);
    o.success = ok;
    o.status = _status(ok, target);
    o.gasUsed = before > left ? before - left : 0;
    uint256 pay = RelayLib.gasPayment(request, o.gasUsed, baseFee, ethPerFeeAsset);
    uint256 latency = block.timestamp <= request.latencyDeadline ? request.latencyTip : 0;
    o.tip = request.relayTip + latency;
    o.owed = pay + o.tip;
    o.remainder = RelayLib.maxGasPayment(request) - pay + request.latencyTip - latency;
  }

  function _enter() internal {
    uint256 slot = ENTERED_SLOT;
    uint256 entered;
    assembly ("memory-safe") {
      entered := tload(slot)
    }
    require(entered == 0, NestedBatch());
    assembly ("memory-safe") {
      tstore(slot, 1)
    }
  }

  function _status(bool ok, address target) internal view returns (uint8) {
    if (ok) return 1;
    return target == msg.sender ? 2 : 0;
  }

  function _refuse(uint256 i) internal pure {
    bytes32 word;
    assembly ("memory-safe") {
      if eq(returndatasize(), 32) {
        returndatacopy(0, 0, 32)
        word := mload(0)
      }
    }
    require(word != REFUSE, CallRefused(i));
  }

  function _record(bytes32 root) internal returns (uint256 position) {
    uint256 size;
    (position, size) = cursor(msg.sender);
    mapping(uint256 => bytes32) storage r = ring[msg.sender];
    uint256 last = uint256(r[position]) >> 192;
    require(last == 0 || block.timestamp > last + MIN_ROOT_AGE, RingFull(position, last + MIN_ROOT_AGE));
    uint256 flag = cursors[msg.sender] & SELF_SETTLED_FLAG;
    r[position] = flag == 0
      ? RelayLibV2.batchCommit(root, block.timestamp)
      : bytes32(uint256(RelayLibV2.batchCommit(root, block.timestamp)) | RelayLibV2.SELF_SETTLED);
    uint256 next = position + 1;
    cursors[msg.sender] = flag | (size << 32) | (next == size ? 0 : next);
    uint256 slot = ENTERED_SLOT;
    assembly ("memory-safe") {
      tstore(slot, 0)
    }
  }

  function _pack(
    bytes memory buf,
    uint256 i,
    bytes32 id,
    uint256 gasUsed,
    uint8 status,
    uint256 owed,
    uint256 remainder,
    uint256 tip
  ) internal pure {
    uint256 word =
      (uint256(uint32(gasUsed)) << 224) | (uint256(status) << 216) | (uint256(uint96(owed)) << 120)
      | (uint256(uint96(remainder)) << 24);
    assembly ("memory-safe") {
      let at := add(add(buf, 32), mul(i, 73))
      mstore(at, id)
      mstore(add(at, 32), word)
      mstore(add(at, 61), shl(160, tip))
    }
  }
}
