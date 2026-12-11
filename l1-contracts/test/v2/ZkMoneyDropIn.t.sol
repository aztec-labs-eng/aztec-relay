// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {console} from "forge-std/console.sol";
import {OutboxWitness, RelayCall, RelayRequest} from "@core/RelayLib.sol";
import {RelayExecutorV2} from "@v2/RelayExecutorV2.sol";
import {RelayLibV2} from "@v2/RelayLibV2.sol";
import {RelayV2Base} from "@test/v2/RelayV2Base.sol";

interface IOxidePortal {
  struct WithdrawContent {
    address executor;
    bytes32 userPayloadHash;
    uint256 amount;
    uint256 proverTip;
    uint256 randomness;
  }

  struct WithdrawArgs {
    WithdrawContent content;
    bytes userPayload;
    bytes relayerPayload;
    uint256 epochNumber;
    uint256 numCheckpointsInEpoch;
    uint256 leafIndex;
    bytes32[] path;
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  function withdraw(WithdrawArgs calldata _args) external;
}

contract RelayWithdrawalAdapter {
  struct Withdrawal {
    IOxidePortal portal;
    IOxidePortal.WithdrawContent content;
    uint256 userPayloadLength;
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes32 teeSignatureR;
    bytes32 teeSignatureS;
    uint8 teeSignatureV;
  }

  error UserPayloadTooLong();

  uint256 internal constant RELAYER_PAYLOAD_BYTES = 20;

  function withdraw4(
    Withdrawal calldata _withdrawal,
    bytes32[4] calldata _userPayload,
    uint256 _epoch,
    uint256 _numCheckpointsInEpoch,
    uint256 _leafIndex,
    bytes32[] calldata _path
  ) external {
    uint256 offset;
    assembly {
      offset := _userPayload
    }
    _withdraw(_args(_withdrawal, offset, 4 * 32), _withdrawal.portal, _epoch, _numCheckpointsInEpoch, _leafIndex, _path);
  }

  function _withdraw(
    IOxidePortal.WithdrawArgs memory _withdrawArgs,
    IOxidePortal _portal,
    uint256 _epoch,
    uint256 _numCheckpointsInEpoch,
    uint256 _leafIndex,
    bytes32[] calldata _path
  ) private {
    _withdrawArgs.epochNumber = _epoch;
    _withdrawArgs.numCheckpointsInEpoch = _numCheckpointsInEpoch;
    _withdrawArgs.leafIndex = _leafIndex;
    _withdrawArgs.path = _path;
    _portal.withdraw(_withdrawArgs);
  }

  function _args(Withdrawal calldata _withdrawal, uint256 _userPayloadOffset, uint256 _userPayloadCapacity)
    private
    pure
    returns (IOxidePortal.WithdrawArgs memory withdrawArgs)
  {
    uint256 length = _withdrawal.userPayloadLength;
    require(length <= _userPayloadCapacity, UserPayloadTooLong());
    bytes calldata userPayload;
    assembly {
      userPayload.offset := _userPayloadOffset
      userPayload.length := length
    }
    withdrawArgs.content = _withdrawal.content;
    withdrawArgs.userPayload = userPayload;
    withdrawArgs.relayerPayload = new bytes(RELAYER_PAYLOAD_BYTES);
    withdrawArgs.checkpointNumber = _withdrawal.checkpointNumber;
    withdrawArgs.withdrawalId = _withdrawal.withdrawalId;
    withdrawArgs.teeSignature =
      abi.encodePacked(_withdrawal.teeSignatureR, _withdrawal.teeSignatureS, _withdrawal.teeSignatureV);
  }
}

interface IMintable {
  function transfer(address to, uint256 amount) external returns (bool);
}

contract OxideStylePortal {
  IMintable internal immutable TOKEN;
  mapping(uint256 epoch => bytes32 root) public roots;
  mapping(bytes32 leaf => bool) public consumed;

  error BadWitness();
  error AlreadyConsumed();
  error BadPayloadHash();

  constructor(IMintable token) {
    TOKEN = token;
  }

  function setRoot(uint256 epoch, bytes32 root) external {
    roots[epoch] = root;
  }

  function messageOf(IOxidePortal.WithdrawContent memory content) public pure returns (bytes32) {
    return Hash.sha256ToField(abi.encode(content));
  }

  function withdraw(IOxidePortal.WithdrawArgs calldata a) external {
    require(keccak256(a.userPayload) == a.content.userPayloadHash, BadPayloadHash());
    bytes32 leaf = messageOf(a.content);
    require(RelayLibV2.shaRoot(leaf, a.leafIndex, a.path) == roots[a.epochNumber], BadWitness());
    require(!consumed[leaf], AlreadyConsumed());
    consumed[leaf] = true;
    (address recipient,) = abi.decode(a.userPayload, (address, uint256));
    TOKEN.transfer(recipient, a.content.amount - a.content.proverTip);
  }
}

contract ZkMoneyDropInTest is RelayV2Base {
  RelayWithdrawalAdapter internal adapter;
  OxideStylePortal internal portal;
  address internal zkmRecipient = makeAddr("zk.money recipient");

  function _withdrawal(uint256 randomness)
    internal
    view
    returns (RelayWithdrawalAdapter.Withdrawal memory w, bytes32[4] memory payload, bytes memory userPayload)
  {
    userPayload = abi.encode(zkmRecipient, uint256(0));
    payload[0] = bytes32(uint256(uint160(zkmRecipient)));
    w.portal = IOxidePortal(address(portal));
    w.content = IOxidePortal.WithdrawContent(address(0xe1), keccak256(userPayload), 5 ether, 0.1 ether, randomness);
    w.userPayloadLength = userPayload.length;
    w.checkpointNumber = 3;
    w.withdrawalId = bytes32(randomness);
  }

  function _setUpPortal() internal {
    adapter = new RelayWithdrawalAdapter();
    portal = new OxideStylePortal(IMintable(address(aztec)));
    aztec.mint(address(portal), 100 ether);
    executorV2.prime(operator, 0, 1024);
  }

  function _relayCall(uint256 randomness, uint64 latencyDeadline) internal returns (RelayCall memory c, bytes32 leaf) {
    (RelayWithdrawalAdapter.Withdrawal memory w, bytes32[4] memory payload,) = _withdrawal(randomness);
    bytes memory args = abi.encode(w, payload);
    leaf = portal.messageOf(w.content);
    bytes32 sibling = bytes32(uint256(0x5151));
    portal.setRoot(41, Hash.sha256ToField(bytes.concat(leaf, sibling)));
    bytes32[] memory path = new bytes32[](1);
    path[0] = sibling;
    c.args = args;
    c.preconditionWitness = OutboxWitness(Epoch.wrap(41), 1, 0, path);
    RelayRequest memory q;
    q.app = bytes32(uint256(0x2a5));
    q.target = address(adapter);
    q.selector = uint32(RelayWithdrawalAdapter.withdraw4.selector);
    q.argsHash = Hash.sha256ToField(args);
    q.hasPrecondition = true;
    q.gasLimit = 300_000;
    q.maxAztecPerGas = 1;
    q.relayTip = 1 ether;
    q.deadline = uint64(block.timestamp + 1 hours);
    q.latencyTip = 0.5 ether;
    q.latencyDeadline = latencyDeadline;
    q.salt = bytes32(randomness);
    c.request = q;
  }

  function test_anOxideStyleWithdrawalRunsThroughTheAdapterAndSettles() public {
    _setUpPortal();
    (RelayCall memory c, bytes32 leaf) = _relayCall(7, uint64(block.timestamp + 10 minutes));
    RelayCall[] memory calls = new RelayCall[](1);
    calls[0] = c;
    vm.prank(operator, operator);
    (bytes32 root, uint256 position, RelayExecutorV2.Outcome[] memory out) = executorV2.executeBatch(calls);
    assertEq(out[0].status, 1);
    assertTrue(portal.consumed(leaf));
    assertEq(aztec.balanceOf(zkmRecipient), 4.9 ether);
    assertEq(out[0].tip, 1.5 ether);
    assertGt(out[0].gasUsed, 0);
    console.log("Oxide-style withdrawal through the adapter, call gas", out[0].gasUsed);

    Run memory r;
    r.calls = calls;
    r.root = root;
    r.position = position;
    r.out = out;
    r.executedAt = vm.getBlockTimestamp();
    _assignSeqs(out);
    uint256[] memory positions = new uint256[](1);
    positions[0] = 3;
    bytes32[] memory ids = new bytes32[](1);
    ids[0] = out[0].id;
    Tree memory ot = _outboxTree(ids, positions, 5);
    _mockEpochRoot(ot.nodes[1]);
    Run[] memory rs = new Run[](1);
    rs[0] = r;
    uint256[][] memory ps = new uint256[][](1);
    ps[0] = positions;
    payeeOverride = operator;
    ClaimArgs memory cl = _claimRuns(rs, ot, ps, EPOCH);
    payeeOverride = address(0);
    vm.prank(operator);
    vaultV2.settle(cl.apps, cl.groups);
    assertEq(vaultV2.balances(operator), out[0].owed);
    assertEq(vaultV2.remainders(cl.apps[0]), out[0].remainder);
    assertTrue(vaultV2.isSpent(seqOf[out[0].id]));
  }

  function test_aLateWithdrawalDoesNotEarnItsLatencyTip() public {
    _setUpPortal();
    vm.warp(block.timestamp + 1 hours);
    (RelayCall memory c,) = _relayCall(8, uint64(block.timestamp - 1));
    RelayCall[] memory calls = new RelayCall[](1);
    calls[0] = c;
    vm.prank(operator, operator);
    (,, RelayExecutorV2.Outcome[] memory out) = executorV2.executeBatch(calls);
    assertEq(out[0].status, 1);
    assertEq(out[0].tip, 1 ether);
    assertEq(out[0].owed + out[0].remainder, 300_000 + 1 ether + 0.5 ether);
  }

  function test_aWithdrawalWithAWrongWitnessFailsAndIsRefundedNotPaid() public {
    _setUpPortal();
    (RelayCall memory c,) = _relayCall(9, uint64(block.timestamp + 10 minutes));
    c.preconditionWitness.path[0] = bytes32(uint256(0xbad));
    RelayCall[] memory calls = new RelayCall[](1);
    calls[0] = c;
    vm.prank(operator, operator);
    (,, RelayExecutorV2.Outcome[] memory out) = executorV2.executeBatch(calls);
    assertEq(out[0].status, 0);
    assertEq(aztec.balanceOf(zkmRecipient), 0);
  }
}
